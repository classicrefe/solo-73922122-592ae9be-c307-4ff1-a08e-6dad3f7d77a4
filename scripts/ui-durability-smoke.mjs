// scripts/ui-durability-smoke.mjs — “先存后播”的真实前端点击级验证（jsdom + esbuild）：
// 控台勾选写入故障 → 点切句/选句 → 提示“本次未生效”、预览不动、投影不换句且显示存储告警；
// 恢复写入 → 点「用原指令号重试」→ 成功，控台与投影一起跟上。
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { webcrypto } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { build } from 'esbuild';

const WORKSPACE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUB = join(WORKSPACE, 'public');

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) {
    passed++;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    failed++;
    console.log(`  \x1b[31m✗ ${name} ${extra}\x1b[0m`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
    s.on('error', rej);
  });
}

async function bundle(entry) {
  const out = await build({
    entryPoints: [join(PUB, entry)],
    bundle: true,
    write: false,
    format: 'iife',
    logLevel: 'silent',
  });
  return out.outputFiles[0].text;
}

function makeWindow(htmlFile, urlPath, base) {
  const html = readFileSync(join(PUB, htmlFile), 'utf8');
  const dom = new JSDOM(html, {
    url: `http://localhost${urlPath}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.fetch = (input, init) => {
    const path = typeof input === 'string' ? input : input.url;
    return fetch(`${base}${path}`, init);
  };
  window.crypto = webcrypto;
  window.EventSource = class {
    close() {}
    addEventListener() {}
  };
  return dom;
}

function relay(dom, kind, data) {
  dom.window.dispatchEvent(
    new dom.window.MessageEvent('message', {
      origin: 'http://localhost',
      data: { source: 'subtitle-demo-relay', kind, data },
    }),
  );
}

async function api(base, method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function main() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'ui-dur-'));
  const child = spawn(process.execPath, [join(WORKSPACE, 'server.js')], {
    cwd: WORKSPACE,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_FILE: join(dataDir, 'state.json'),
      ALLOW_SHUTDOWN: '1',
      ENABLE_FAULT_INJECTION: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));

  try {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${base}/api/health`)).ok) break;
      } catch {}
      await sleep(150);
    }

    const consoleBundle = await bundle('console.js');
    const projectionBundle = await bundle('projection.js');
    await api(base, 'POST', '/api/reset');
    await sleep(150);

    console.log('\n— 正常切句基线 —');
    const domA = makeWindow('console.html', '/console/A?embed=1&relay=1', base);
    domA.window.eval(consoleBundle);
    await sleep(500);
    const d = domA.window.document;

    const domP = makeWindow('projection.html', '/projection?embed=1&relay=1', base);
    domP.window.eval(projectionBundle);
    await sleep(500);
    const pd = domP.window.document;

    let st = (await api(base, 'GET', '/api/state')).body;
    relay(domA, 'snapshot', st);
    relay(domP, 'snapshot', st);
    await sleep(120);
    check('控台初始显示第 1 / 7 句', d.getElementById('airIndex').textContent.includes('第 1 / 7 句'));
    check('投影初始显示首句', pd.getElementById('cueZh').textContent === st.current.zh);

    d.getElementById('btnNext').click();
    await sleep(350);
    st = (await api(base, 'GET', '/api/state')).body;
    check('正常切句服务端 index=1', st.currentIndex === 1);
    relay(domA, 'state', st);
    relay(domP, 'state', st);
    await sleep(120);
    check('控台预览到第 2 / 7 句', d.getElementById('airIndex').textContent.includes('第 2 / 7 句'));
    check('投影跟随到第 2 句', pd.getElementById('cueZh').textContent === st.current.zh);

    console.log('\n— 开启写入故障：切句提示未生效，控台/投影都不动 —');
    const faultBox = d.getElementById('optWriteFault');
    check('控台存在写入故障勾选框', !!faultBox);
    faultBox.checked = true;
    faultBox.dispatchEvent(new domA.window.Event('change', { bubbles: true }));
    await sleep(300);
    check('控台顶部存储横幅出现', d.getElementById('storageBanner').hidden === false);

    d.getElementById('btnNext').click();
    await sleep(500);
    let txt = d.getElementById('resultBox').textContent;
    check('结果框提示“本次未生效”', txt.includes('本次未生效'), txt.slice(0, 120));
    check('结果框说明可用原指令号重试', txt.includes('原指令号'));
    check('重试按钮进入脉冲提示态', d.getElementById('btnResend').classList.contains('pulse-fault'));
    check('重试按钮文案提示用原指令号重试', d.getElementById('btnResend').textContent.includes('原指令号'));

    st = (await api(base, 'GET', '/api/state')).body;
    check('故障切句后服务端仍 index=1', st.currentIndex === 1);
    check('控台预览仍为第 2 / 7 句', d.getElementById('airIndex').textContent.includes('第 2 / 7 句'));

    // 投影收到存储告警，但没有收到任何新 state：画面仍是第 2 句
    relay(domP, 'storage', { writeOk: false });
    await sleep(80);
    check('投影显示存储写入失败告警', pd.getElementById('storageWarn').hidden === false);
    check('投影画面仍是第 2 句（未换句）', pd.getElementById('cueZh').textContent !== '' &&
      pd.getElementById('cueZh').textContent === st.current.zh);

    console.log('\n— 故障期选句（goto）同样提示未生效 —');
    d.querySelector('.line-row[data-index="4"]').click();
    await sleep(500);
    txt = d.getElementById('resultBox').textContent;
    check('选句 goto 失败也提示“本次未生效”', txt.includes('本次未生效'), txt.slice(0, 100));
    st = (await api(base, 'GET', '/api/state')).body;
    check('故障选句后服务端仍 index=1', st.currentIndex === 1);

    console.log('\n— 恢复写入 → 原指令号重试成功，双页跟上 —');
    // 取消勾选 = 调接口恢复写入
    faultBox.checked = false;
    faultBox.dispatchEvent(new domA.window.Event('change', { bubbles: true }));
    await sleep(350);
    check('恢复后控台存储横幅消失', d.getElementById('storageBanner').hidden === true);

    // 上一条失败的是 goto index=4（最后一次 lastInstruction）；点重试应保留原号与 index=4
    d.getElementById('btnResend').click();
    await sleep(600);
    const box = d.getElementById('resultBox');
    txt = box.textContent;
    check('重试结果框为成功样式', box.classList.contains('good'), box.className);
    check('重试成功文案含“选句跳转”', txt.includes('选句'), txt.slice(0, 80));
    st = (await api(base, 'GET', '/api/state')).body;
    check('原号 goto 重试后服务端 index=4', st.currentIndex === 4, `index=${st.currentIndex}`);
    check('成功后脉冲提示态移除', !d.getElementById('btnResend').classList.contains('pulse-fault'));

    relay(domA, 'state', st);
    relay(domP, 'state', st);
    relay(domP, 'storage', st.storage || { writeOk: true });
    await sleep(150);
    check('控台预览跳到第 5 / 7 句', d.getElementById('airIndex').textContent.includes('第 5 / 7 句'));
    check('投影跳到所选第 5 句', pd.getElementById('cueZh').textContent === st.current.zh);
    check('投影存储告警消失', pd.getElementById('storageWarn').hidden === true);

    console.log('\n— 同号再点重发：回放原结果，不多跳 —');
    d.getElementById('btnResend').click();
    await sleep(500);
    txt = d.getElementById('resultBox').textContent;
    check('结果框显示幂等重放标记', txt.includes('幂等重放'));
    st = (await api(base, 'GET', '/api/state')).body;
    check('重放后仍 index=4', st.currentIndex === 4);

    domA.window.close();
    domP.window.close();
  } catch (err) {
    failed++;
    console.error('\x1b[31mUI 持久性测试异常:\x1b[0m', err);
  } finally {
    try {
      await fetch(`${base}/api/shutdown`, { method: 'POST' });
    } catch {}
    await sleep(400);
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
  }

  console.log(`\nUI 持久性结果：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
}

main();
