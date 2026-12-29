"""Run with Python Playwright and system Chromium. Never load the production app."""
import json
import shutil
from pathlib import Path
from playwright.sync_api import sync_playwright

KEYS = ['tns_estimate_headers', 'tns_estimate_lines', 'tns_unit_master',
        'tns_item_group_mapping', 'tns_autosave']
URL = 'http://127.0.0.1:8000/backup.html'
HTML = Path(__file__).resolve().parents[1] / 'backup.html'


def fixture(n):
    headers, lines = [], []
    for i in range(n):
        num = f'E-20261227-{i+1:03}'
        headers.append(dict(estimate_id=num, customer_name='가상 "상사" & <테스트> 🏕\n',
                            total_amount='33,000', vat_on=True))
        for no, kind in enumerate(['item', 'labor'], 1):
            lines.append(dict(estimate_id=num, line_no=no, line_type=kind,
                              item_name='천막/설치', quantity='1', unit_price='15000',
                              total_amount='15000'))
    return dict(zip(KEYS, [json.dumps(headers, ensure_ascii=False, indent=2),
                           json.dumps(lines), '["개"]', '[]', '{"memo":"가상"}']))


def check(browser, name, data, expected, warnings=(), width=360, blocked=False, incomplete=False):
    page = browser.new_page(viewport=dict(width=width, height=780), is_mobile=True,
                            has_touch=True, accept_downloads=True)
    errors, external = [], []
    page.on('pageerror', lambda e: errors.append(str(e)))

    def handle(route):
        if route.request.url == URL:
            route.fulfill(path=HTML, content_type='text/html; charset=utf-8')
        else:
            external.append(route.request.url)
            route.abort()

    page.route('**/*', handle)
    # A frozen read-only double. No browser storage is populated, even for fixtures.
    page.add_init_script("""
        window.fixture = %s;
        window.writes = [];
        const record = () => window.writes.push('write');
        Object.defineProperty(window,'localStorage',{get(){
          if(window.denied) throw Error('blocked');
          return new Proxy({getItem:k=>window.fixture[k] ?? null,
                            setItem:record, removeItem:record, clear:record},
                           {set:record, deleteProperty:record, defineProperty:record});
        }});
    """ % json.dumps(data))
    page.goto(URL)
    assert page.locator('#rows .row').count() == 5
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    assert page.locator('#download').bounding_box()['height'] >= 44
    assert '자동저장 내용이 덮어' in page.inner_text('main')
    assert '백업 전에는 견적 화면을 열거나 새로고침하지 마세요.' in page.inner_text('main')
    if KEYS[4] not in data:
        assert page.locator('#rows .row').last.locator('span').last.inner_text() == '임시 견적 없음(정상)'
    notice = ['백업할 견적이 없습니다. 저장소 출처를 확인하세요.'] if blocked else []
    assert page.inner_text('#issues').splitlines() == notice + list(warnings), name
    for selector, n in zip(('#headers', '#lines'), expected):
        assert page.inner_text(selector) == ('확인 불가' if n is None else f'{n:,}건')
    if blocked:
        attempts = []
        page.on('download', lambda d: attempts.append(d))
        assert page.is_disabled('#download')
        page.evaluate('download()')
        assert '차단' in page.inner_text('#status')
        assert page.evaluate('window.fixture') == data and not page.evaluate('window.writes')
        assert not attempts and not errors and not external
        page.close()
        print('PASS', name)
        return
    assert page.is_enabled('#download')
    valid_count = len({row['estimate_id'] for row in json.loads(data.get(KEYS[0], '[]'))
                       if isinstance(row, dict) and isinstance(row.get('estimate_id'), str)
                       and row['estimate_id'].strip()}) if expected[0] is not None else 0
    if not valid_count:
        assert '전체 백업 불가' in page.inner_text('#status')
        assert page.inner_text('#download') == '남은 원문만 다운로드'
    for selector in ('#status', '#download'):
        assert ('불완전한 백업' in page.inner_text(selector)) == incomplete
    with page.expect_download(timeout=4000) as event:
        page.tap('#download')
    download = event.value
    assert download.suggested_filename.endswith('.json')
    result = json.loads(download.path().read_bytes())
    assert result['raw'] == {key: data.get(key) for key in KEYS}
    assert result['version'] == 1 and result['createdAt'].endswith('Z')
    assert result['source']['app'] == '/estimate.html'
    diag = result['diagnostics']
    assert (diag['headerCount'], diag['lineCount']) == expected
    assert diag['issues'] == list(warnings) and diag['hasContent']
    assert page.evaluate('window.fixture') == data and not page.evaluate('window.writes')
    assert diag['validHeaderCount'] == valid_count
    assert diag['incomplete'] is incomplete
    assert ('불완전한 백업' in page.inner_text('#status')) == incomplete
    assert ('원본이 일치' if valid_count and not incomplete else '전체 백업으로 사용하지 마세요') in page.inner_text('#status')
    if not valid_count:
        assert '전체 백업 불가' in page.inner_text('#status')
        assert '원본이 일치' not in page.inner_text('#status')
    if name == 'normal':
        page.screenshot(path='/tmp/tns-mobile.png', full_page=True)
        extra = []
        page.on('download', lambda d: extra.append(d))
        page.evaluate("window.fixture.tns_autosave='{}'")
        page.tap('#download')
        assert '바뀌었습니다' in page.inner_text('#status') and not extra
        page.evaluate("""document.addEventListener('click', e => {
          if (e.target.tagName === 'A') window.fixture.tns_autosave = '{"memo":"changed"}';
        })""")
        with page.expect_download(timeout=4000) as changed:
            page.tap('#download')
        assert '원본이 변경' in page.inner_text('#status')
        assert json.loads(changed.value.path().read_bytes())['raw'][KEYS[4]] == '{}'
        page.evaluate('window.denied=true')
        page.tap('#refresh')
        assert page.is_disabled('#download') and '읽을 수 없습니다' in page.inner_text('#status')
    assert not errors and not external, (errors, external)
    page.close()
    print('PASS', name)


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=shutil.which('chromium'))
    check(browser, 'normal', fixture(1), (1, 2))
    check(browser, 'many', fixture(500), (500, 1000), width=412)
    labels = ['견적 기본정보', '상세 품목', '단위 마스터', '품목 분류 규칙', '임시 견적']
    missing = [label + ' · 키 누락' for label in labels[:4]]
    check(browser, 'empty storage', {}, (None, None), missing, 320, blocked=True)
    empty = fixture(0)
    empty[KEYS[4]] = '{}'
    check(browser, 'defaults only', empty, (0, 0), blocked=True)
    check(browser, 'missing', {KEYS[0]: '[]'}, (0, None), missing[1:], blocked=True)
    check(browser, 'draft only', fixture(0), (0, 0))
    blank_draft = fixture(0)
    blank_draft[KEYS[4]] = json.dumps(dict(estimate_id='E-20261229-001', work_type='어닝',
        client_name='', work_name='', memo='', vat_on=True, statement_on=False,
        lines=[dict(line_type='item', item_name='', quantity='', unit='', unit2='', unit_price='')],
        saved_at='2026-12-29T00:00:00Z'))
    check(browser, 'blank autosave is not a full backup', blank_draft, (0, 0))
    invalid_headers = fixture(0)
    invalid_headers[KEYS[0]] = '[null,{}]'
    check(browser, 'invalid headers are not saved estimates', invalid_headers, (2, 0),
          ['견적 ID 누락 또는 오류 2건'])
    for i in range(5):
        partial = fixture(1)
        del partial[KEYS[i]]
        issues = missing[i:i+1]
        if i == 0:
            issues.append('연결된 견적이 없는 품목 2건')
        if i == 1:
            issues.append('상세 품목이 없는 견적 1건')
        check(browser, 'missing ' + KEYS[i], partial,
              (None if i == 0 else 1, None if i == 1 else 2), issues, incomplete=(i == 1))
    check(browser, 'broken', {KEYS[0]: '[{"잘림":', KEYS[1]: '', KEYS[2]: 'null'},
          (None, None), ['견적 기본정보 · JSON 오류', '상세 품목 · 빈 문자열 · JSON 오류',
                         '단위 마스터 · 형식 오류', *missing[3:],
                         '견적과 품목의 연결을 확인할 수 없습니다.'], 320)
    bad = fixture(2)
    h, lines = [json.loads(bad[k]) for k in KEYS[:2]]
    bad[KEYS[0]] = json.dumps(h + [h[0], None])
    bad[KEYS[1]] = json.dumps([lines[0], lines[0], dict(estimate_id='orphan', line_no=1), {}])
    check(browser, 'integrity', bad, (4, 4), ['견적 ID 중복 1건', '견적 ID 누락 또는 오류 1건',
          '동일 견적 내 품목 번호 중복 1건', '연결된 견적이 없는 품목 1건',
          '품목 번호 누락 또는 오류 1건', '품목의 견적 ID 누락 또는 오류 1건', '상세 품목이 없는 견적 1건'], incomplete=True)
    invalid = fixture(1)
    invalid[KEYS[1]] = json.dumps([dict(estimate_id=h[0]['estimate_id'])] * 2 +
                                  [dict(lines[0], line_no=0)] * 2)
    check(browser, 'invalid numbers are not duplicates', invalid, (1, 4),
          ['품목 번호 누락 또는 오류 4건'], incomplete=True)
    padded = {k: '  \t\r\n' + v + '\n\t  ' for k, v in fixture(1).items()}
    check(browser, 'raw whitespace on all five keys', padded, (1, 2))
    for raw, reason in [(' [ ', 'JSON 오류'), ('{}', '형식 오류'), ('', '빈 문자열 · JSON 오류')]:
        check(browser, 'broken lines ' + reason, {**fixture(1), KEYS[1]: raw}, (1, None),
              ['상세 품목 · ' + reason, '견적과 품목의 연결을 확인할 수 없습니다.'], incomplete=True)
    check(browser, 'empty lines', {**fixture(1), KEYS[1]: '[]'}, (1, 0),
          ['상세 품목이 없는 견적 1건'], incomplete=True)
    check(browser, 'one estimate missing lines', {**fixture(2), KEYS[1]: fixture(1)[KEYS[1]]},
          (2, 2), ['상세 품목이 없는 견적 1건'], incomplete=True)
    browser.close()
