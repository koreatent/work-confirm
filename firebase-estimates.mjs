const estimateNumber = /^E-[0-9]{8}-[0-9]{3,}$/;
const internalId = /^[a-zA-Z0-9-]{1,64}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bytes = value => new TextEncoder().encode(JSON.stringify(value)).length;

// Ignore object key order while preserving array order and original field values.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!object(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

async function fingerprint(value) {
  const buffer = new TextEncoder().encode(JSON.stringify(canonical(value)));
  const hash = await globalThis.crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function validateRecord(header, lines) {
  if (!object(header) || !estimateNumber.test(header.estimate_id) ||
      !['draft', 'approved'].includes(header.estimate_status) ||
      !Array.isArray(lines) || lines.length === 0 || bytes({header, lines}) > 700_000) {
    throw new Error('견적 형식 또는 크기를 확인해 주세요.');
  }
  const numbers = new Set();
  for (const line of lines) {
    if (!object(line) || line.estimate_id !== header.estimate_id ||
        !['item', 'labor'].includes(line.line_type) ||
        !Number.isSafeInteger(line.line_no) || line.line_no < 1 || numbers.has(line.line_no)) {
      throw new Error('상세 품목 연결이나 번호를 확인해 주세요.');
    }
    numbers.add(line.line_no);
  }
}

export async function prepareImport(backup) {
  if (backup?.format !== 'tns-estimate-backup' || backup.version !== 1 || !object(backup.raw)) {
    throw new Error('TNS 버전 1 백업을 선택해 주세요.');
  }
  const {tns_estimate_headers: rawHeaders, tns_estimate_lines: rawLines} = backup.raw;
  if (typeof rawHeaders !== 'string' || typeof rawLines !== 'string') {
    throw new Error('견적이나 상세 품목 원문이 누락됐습니다.');
  }
  const headers = JSON.parse(rawHeaders);
  const lines = JSON.parse(rawLines);
  if (!Array.isArray(headers) || headers.length === 0 || !Array.isArray(lines)) {
    throw new Error('이전할 견적과 상세 품목이 필요합니다.');
  }
  const groups = new Map();
  for (const header of headers) {
    if (!object(header) || !estimateNumber.test(header.estimate_id) || groups.has(header.estimate_id)) {
      throw new Error('잘못됐거나 중복된 견적번호가 있습니다.');
    }
    groups.set(header.estimate_id, []);
  }
  for (const line of lines) {
    if (!object(line) || !groups.has(line.estimate_id)) {
      throw new Error('연결할 견적이 없는 상세 품목이 있습니다.');
    }
    groups.get(line.estimate_id).push(line);
  }
  return Promise.all(headers.map(async header => {
    const detail = groups.get(header.estimate_id).sort((a, b) => a.line_no - b.line_no);
    validateRecord(header, detail);
    return {header, lines: detail, sourceDigest: await fingerprint({header, lines: detail})};
  }));
}

export function createEstimateStore(fs, db, uid) {
  const scope = ['users', uid];
  const estimateRef = id => fs.doc(db, ...scope, 'estimates', id);
  const numberRef = number => fs.doc(db, ...scope, 'numbers', number);
  const estimates = fs.collection(db, ...scope, 'estimates');
  const collision = () => new Error('새 견적번호를 배정하지 못했습니다. 저장 기록을 새로고침해 주세요.');
  const conflict = () => new Error('다른 기기에서 변경된 견적입니다. 작성 내용을 별도로 보관한 후 저장 기록을 다시 열어 주세요.');

  const writeNew = (transaction, ref, number, data, sourceDigest) => {
    transaction.set(ref, {...data, revision: 1, deleted: false, updatedAt: fs.serverTimestamp()});
    transaction.set(numberRef(number), {recordId: ref.id, sourceDigest});
  };

  return {
    newId: () => fs.doc(estimates).id,
    subscribe: (update, error) => fs.onSnapshot(estimates, {includeMetadataChanges: true}, snapshot => {
      update(snapshot.docs.filter(doc => internalId.test(doc.id) && doc.data().deleted === false)
        .map(doc => ({id: doc.id, ...doc.data()})), snapshot.metadata.fromCache);
    }, error),

    async save({id, revision, header, lines}) {
      if (!internalId.test(id)) throw new Error('견적 식별자가 올바르지 않습니다.');
      validateRecord(header, lines);
      const ref = estimateRef(id);
      return fs.runTransaction(db, async transaction => {
        const current = await transaction.get(ref);
        if (revision === null) {
          if (current.exists()) throw conflict();
          const [prefix, day, suffix] = header.estimate_id.split('-');
          for (let step = 0; step < 20; step++) {
            const number = [prefix, day, String(Number(suffix) + step).padStart(3, '0')].join('-');
            const reserved = await transaction.get(numberRef(number));
            if (reserved.exists()) continue;
            const numberedHeader = {...header, estimate_id: number};
            const numberedLines = lines.map(line => ({...line, estimate_id: number}));
            writeNew(transaction, ref, number, {header: numberedHeader, lines: numberedLines}, null);
            return {revision: 1, number};
          }
          throw collision();
        }
        const stored = current.data();
        if (!stored || stored.deleted || stored.revision !== revision ||
            stored.header.estimate_id !== header.estimate_id || stored.header.estimate_status === 'approved') {
          throw conflict();
        }
        transaction.update(ref, {header, lines, revision: revision + 1, updatedAt: fs.serverTimestamp()});
        return {revision: revision + 1, number: header.estimate_id};
      });
    },

    async remove(id, revision) {
      if (!internalId.test(id)) throw new Error('견적 식별자가 올바르지 않습니다.');
      await fs.runTransaction(db, async transaction => {
        const ref = estimateRef(id);
        const stored = (await transaction.get(ref)).data();
        if (!stored || stored.deleted || stored.revision !== revision) throw conflict();
        transaction.update(ref, {deleted: true, revision: revision + 1, updatedAt: fs.serverTimestamp()});
      });
    },

    async importRecord(record) {
      const {header, lines, sourceDigest} = record;
      const number = header.estimate_id;
      const ref = fs.doc(estimates);
      return fs.runTransaction(db, async transaction => {
        const reservation = await transaction.get(numberRef(number));
        if (reservation.exists()) {
          const existing = reservation.data();
          if (existing.sourceDigest !== sourceDigest || !internalId.test(existing.recordId)) return 'conflict';
          const restored = (await transaction.get(estimateRef(existing.recordId))).data();
          if (!restored || restored.deleted) return 'conflict';
          return 'existing';
        }
        writeNew(transaction, ref, number, {header, lines}, sourceDigest);
        return 'created';
      });
    },
  };
}
