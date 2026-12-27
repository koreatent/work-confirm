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


def check(browser, name, data, expected, warnings=(), width=360):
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
        Object.defineProperty(window,'localStorage',{get(){
          if(window.denied) throw Error('blocked');
          return Object.freeze({getItem:k=>window.fixture[k] ?? null});
        }});
    """ % json.dumps(data))
    page.goto(URL)
    assert page.locator('#rows .row').count() == 5
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    assert page.locator('#download').bounding_box()['height'] >= 44
    for warning in warnings:
        assert warning in page.locator('section').inner_text(), warning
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
    if not warnings:
        assert not diag['issues']
    assert page.evaluate('window.fixture') == data
    assert '원본이 일치' in page.inner_text('#status')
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
    check(browser, 'empty arrays', fixture(0), (0, 0))
    check(browser, 'empty storage', {}, (None, None), ['키 누락'], 320)
    check(browser, 'missing', {KEYS[0]: '[]'}, (0, None), ['빈 배열', '키 누락'])
    check(browser, 'broken', {KEYS[0]: '[{"잘림":', KEYS[1]: '', KEYS[2]: 'null'},
          (None, None), ['JSON 오류', '빈 문자열', '형식 오류'], 320)
    bad = fixture(2)
    h, lines = [json.loads(bad[k]) for k in KEYS[:2]]
    bad[KEYS[0]] = json.dumps(h + [h[0], None])
    bad[KEYS[1]] = json.dumps([lines[0], lines[0], dict(estimate_id='orphan', line_no=1), {}])
    check(browser, 'integrity', bad, (4, 4), ['견적 ID 중복', '품목 번호 중복',
          '연결된 견적이 없는 품목', '상세 품목이 없는 견적', '품목의 견적 ID 누락'])
    browser.close()
