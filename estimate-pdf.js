/* PDF export captures the same document templates used for PNG. */
const EstimatePdf = (() => {
  const WIDTH_MM = 210;
  const HEIGHT_MM = 297;
  let active;
  let library;

  function loadPDFLibrary() {
    if (window.jspdf?.jsPDF) return Promise.resolve(window.jspdf.jsPDF);
    if (!library) {
      library = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'assets/vendor/jspdf.umd.min.js';
        script.onload = () => window.jspdf?.jsPDF ? resolve(window.jspdf.jsPDF) : reject();
        script.onerror = reject;
        document.head.append(script);
      }).catch(error => {
        library = undefined;
        throw error;
      });
    }
    return library;
  }

  function clear() {
    if (!active) return;
    for (const url of active.urls) URL.revokeObjectURL(url);
    active = undefined;
    document.querySelector('#pdf-pages').replaceChildren();
    document.querySelector('#pdf-download').removeAttribute('href');
  }

  function createPages(stage, markup, continuedHeader) {
    const template = document.createElement('template');
    template.innerHTML = markup.trim();
    const source = template.content.firstElementChild;
    const table = source.querySelector('[data-pdf-items]');
    const rows = [...table.tBodies[0].rows];
    const footer = [...source.querySelector('[data-pdf-footer]').children];
    const firstHeader = [...source.children].filter(node => node !== table && !node.hasAttribute('data-pdf-footer'));
    const pages = [];
    let sheet, content, body, hasBlock;

    function newPage() {
      sheet = document.createElement('div');
      sheet.className = 'tns-pdf-sheet';
      content = document.createElement('div');
      content.className = 'tns-pdf-content';
      if (pages.length === 0) content.append(...firstHeader.map(node => node.cloneNode(true)));
      else content.insertAdjacentHTML('beforeend', continuedHeader(pages.length + 1));
      sheet.append(content);
      stage.append(sheet);
      pages.push(sheet);
      body = undefined;
      hasBlock = false;
    }
    function fits() {
      return content.getBoundingClientRect().bottom <= sheet.getBoundingClientRect().bottom - 52;
    }
    function addRow(row) {
      if (!body) {
        const copy = table.cloneNode(true);
        body = copy.tBodies[0];
        body.replaceChildren();
        content.append(copy);
      }
      body.append(row);
    }
    // If one indivisible block is taller than a page, keep it whole and scale it down.
    function fitSingleBlock() {
      const available = sheet.getBoundingClientRect().bottom - content.getBoundingClientRect().top - 54;
      const height = content.getBoundingClientRect().height;
      content.style.zoom = Math.min(1, available / height);
    }

    newPage();
    for (const row of rows) {
      addRow(row);
      if (!fits()) {
        row.remove();
        if (!body.rows.length) {
          body.closest('table').remove();
          body = undefined;
        }
        if (hasBlock || pages.length === 1) newPage();
        addRow(row);
        if (!fits()) {
          fitSingleBlock();
          hasBlock = true;
          // The scaled page is full. The next block starts on a regular page.
          body = undefined;
        }
      }
      hasBlock = true;
      if (content.style.zoom) body = undefined;
      if (rows.at(-1) !== row && content.style.zoom) newPage();
    }
    for (const block of footer) {
      if (content.style.zoom) newPage();
      content.append(block);
      if (!fits()) {
        block.remove();
        if (hasBlock || pages.length === 1) newPage();
        content.append(block);
        if (!fits()) fitSingleBlock();
      }
      hasBlock = true;
    }
    return pages;
  }

  async function open(markup, continuedHeader, filename) {
    const dialog = document.querySelector('#pdf-dialog');
    clear();
    const run = {urls: []};
    active = run;
    const status = dialog.querySelector('#pdf-status');
    const images = dialog.querySelector('#pdf-pages');
    const download = dialog.querySelector('#pdf-download');
    download.hidden = true;
    status.textContent = 'PDF를 만드는 중입니다.';
    if (!dialog.open) dialog.showModal();
    const stage = document.createElement('div');
    stage.className = 'tns-pdf-stage';
    stage.setAttribute('aria-hidden', 'true');
    document.body.append(stage);

    try {
      const [JsPDF, fonts] = await Promise.all([
        loadPDFLibrary(),
        document.fonts.load('12px "TNS Korean"', '한글'),
      ]);
      if (!fonts.length || typeof window.html2canvas !== 'function') throw new Error('resources');
      if (active !== run) return;
      const pages = createPages(stage, markup, continuedHeader);
      await Promise.all([...stage.querySelectorAll('img')].map(image => image.decode().catch(() => {})));
      const pdf = new JsPDF({orientation: 'portrait', unit: 'mm', format: 'a4', compress: true});

      for (const [index, page] of pages.entries()) {
        if (active !== run) return;
        const canvas = await window.html2canvas(page, {
          scale: 2, backgroundColor: '#ffffff', logging: false,
          windowWidth: 850, windowHeight: 1200,
          width: Math.ceil(page.getBoundingClientRect().width),
          height: Math.ceil(page.getBoundingClientRect().height),
          scrollX: 0, scrollY: 0,
        });
        const jpeg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.94));
        canvas.width = canvas.height = 0;
        if (active !== run) return;
        if (!jpeg) throw new Error('image');
        if (index) pdf.addPage('a4', 'portrait');
        pdf.addImage(new Uint8Array(await jpeg.arrayBuffer()), 'JPEG', 0, 0, WIDTH_MM, HEIGHT_MM);
        if (active !== run) return;
        const image = document.createElement('img');
        const url = URL.createObjectURL(jpeg);
        run.urls.push(url);
        image.src = url;
        image.alt = '견적서 ' + (index + 1) + '페이지';
        images.append(image);
      }
      const url = URL.createObjectURL(pdf.output('blob'));
      run.urls.push(url);
      download.href = url;
      download.download = filename;
      download.hidden = false;
      status.textContent = 'A4 · ' + pages.length + '페이지';
    } catch {
      if (active === run) {
        clear();
        status.textContent = 'PDF를 만들지 못했습니다. 페이지를 다시 열고 시도해 주세요.';
      }
    } finally {
      stage.remove();
    }
  }

  const dialog = document.querySelector('#pdf-dialog');
  dialog.addEventListener('close', () => { if (!dialog.open) clear(); });
  return {open, clear};
})();
