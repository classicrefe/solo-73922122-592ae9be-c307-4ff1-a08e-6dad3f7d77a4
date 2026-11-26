// scripts/verify-durability.mjs — “先存后播”持久性专项自检：
// 1) 正常切句：上屏位置 + 指令回执在同一 JSON 快照里原子落盘；
// 2) 真实文件系统写入失败（chmod 只读目录 / 只读文件）：
//    - 指令收到 5xx PERSIST_FAILED 且明示“本次未生效”
//    - /api/state 位置不变、磁盘快照不变、失败指令号不占号
//    - SSE 不广播 state（投影留在原句）
// 3) 恢复写入后可用原指令号重试：按重试时当班/任期处理；
//    成功后同号再发返回首次结果（Idempotent-Replay）；
// 4) 选句 goto 同样满足；
// 5) 重启后位置与回执仍可取回，SSE snapshot 即最后保存的字幕。
//
// 另测故障注入 HTTP 接口（ENABLE_FAULT_INJECTION=1）。
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import net from 'node:net';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) {
    passed += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    failed += 1;
    console.log(`  \x1b[31m✗ ${name} ${extra}\x1b[0m`);
  }
}

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

function getFreePort() {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => res(p));
    });
    srv.on('error', rej);
  });
}

async function waitHealth(base, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return;
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('server health timeout');
}

function startServer(port, dataFile) {
  const logs = [];
  const child = spawn(process.execPath, [join(root, 'server.js')], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_FILE: dataFile,
      ALLOW_SHUTDOWN: '1',
      ENABLE_FAULT_INJECTION: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.on('error', (err) => logs.push(`[spawn-error] ${err.message}`));
  child.stdout.on('data', (d) => logs.push(`[out] ${d}`));
  child.stderr.on('data', (d) => logs.push(`[err] ${d}`));
  child.logs = logs;
  return child;
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolvePromise) => {
    if (child.exitCode !== null) return resolvePromise();
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolvePromise();
    }, timeoutMs);
    function onExit() {
      clearTimeout(timer);
      resolvePromise();
    }
    child.once('exit', onExit);
  });
}

async function stopServer(child, base) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (base) {
    try {
      await fetch(`${base}/api/shutdown`, { method: 'POST' });
    } catch {
      /* may have exited */
    }
  }
  await waitForExit(child, 2000);
  if (child.exitCode === null) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    await waitForExit(child, 1000);
  }
}

async function req(base, method, path, body, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${base}${path}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { __notJson: text.slice(0, 160) };
  }
  return { status: res.status, body: json, headers: res.headers };
}

function readSnapshot(dataFile) {
  return JSON.parse(readFileSync(dataFile, 'utf8'));
}

async function openStateSse(base) {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/events`, { signal: ac.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const stateFrames = [];
  (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (raw.startsWith('event: state') || raw.includes('\nevent: state')) {
            const line = raw.split('\n').find((l) => l.startsWith('data:'));
            if (line) {
              try { stateFrames.push(JSON.parse(line.slice(5).trim())); } catch { /* ignore */ }
            }
          }
        }
      }
    } catch {
      /* aborted */
    }
  })();
  return { stateFrames, close: () => ac.abort() };
}

async function main() {
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), 'subtitle-dur-'));
  const dataFile = join(dir, 'state.json');

  let child = startServer(port, dataFile);
  let sse = null;
  try {
    await waitHealth(base);

    console.log('\n— 基线：重置 + 正常切句，位置与回执一起落盘 —');
    let r = await req(base, 'POST', '/api/reset');
    check('reset 200', r.status === 200, `status=${r.status}`);

    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-ok-1', console: 'A', epoch: 1, action: 'next',
    });
    check('正常切句 200 → index=1', r.status === 200 && r.body.currentIndex === 1, `status=${r.status}`);

    const snap = readSnapshot(dataFile);
    check('磁盘快照 state.currentIndex=1', snap.state?.currentIndex === 1);
    check('磁盘快照含同一指令回执 dur-ok-1 且为 200',
      snap.outcomes?.['dur-ok-1']?.status === 200 &&
      snap.outcomes['dur-ok-1'].body?.currentIndex === 1);
    check('位置与回执在同一个 state.json 中（一起原子保存）',
      Boolean(snap.state) && Boolean(snap.outcomes));

    sse = await openStateSse(base);
    await new Promise((r2) => setTimeout(r2, 200));

    console.log('\n— 故障注入接口：开启 / 503 / 不占号 / 恢复 —');
    r = await req(base, 'POST', '/api/test/write-fault', { enabled: true });
    check('开启写入故障 → writeOk=false', r.status === 200 && r.body.writeOk === false);

    const revBefore = (await req(base, 'GET', '/api/state')).body.revision;
    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-fault-api-1', console: 'A', epoch: 1, action: 'next',
    });
    check('故障期切句 → 503 PERSIST_FAILED',
      r.status === 503 && r.body.code === 'PERSIST_FAILED', `status=${r.status} code=${r.body?.code}`);
    check('响应明示本次未生效 / 可重试',
      r.body.effective === false && r.body.persisted === false &&
      r.body.retryable === true && /未生效/.test(r.body.message || ''));
    check('503 响应头 X-Effective: false', r.headers.get('x-effective') === 'false');

    let s = (await req(base, 'GET', '/api/state')).body;
    check('服务端位置未前进（仍 index=1）', s.currentIndex === 1 && s.revision === revBefore);
    await new Promise((r2) => setTimeout(r2, 350));
    check('故障指令没有广播新的 state（投影不换句）',
      sse.stateFrames.every((f) => f.revision <= revBefore),
      `frames=${sse.stateFrames.length}`);

    const snapFault = readSnapshot(dataFile);
    check('磁盘上没有失败指令的回执（不占号）',
      !Object.prototype.hasOwnProperty.call(snapFault.outcomes || {}, 'dur-fault-api-1'));
    check('磁盘位置仍是 index=1', snapFault.state.currentIndex === 1);

    // 故障未恢复时用原号再试：仍是 503，仍不前进
    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-fault-api-1', console: 'A', epoch: 1, action: 'next',
    });
    check('故障持续期原号重试仍是 503', r.status === 503 && r.body.code === 'PERSIST_FAILED');
    s = (await req(base, 'GET', '/api/state')).body;
    check('再次失败后位置依旧 index=1', s.currentIndex === 1);

    // 恢复 + 原号重试（同任期同控台）
    r = await req(base, 'POST', '/api/test/write-fault', { enabled: false });
    check('关闭故障开关 → writeOk=true（立即试写成功）', r.status === 200 && r.body.writeOk === true);

    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-fault-api-1', console: 'A', epoch: 1, action: 'next',
    });
    check('恢复后原号重试 → 200 且 index=2（只前进这一次）',
      r.status === 200 && r.body.currentIndex === 2, `status=${r.status}`);
    check('首次成功重试不带 Idempotent-Replay', r.headers.get('idempotent-replay') !== 'true');

    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-fault-api-1', console: 'A', epoch: 1, action: 'next',
    });
    check('同号再发 → Idempotent-Replay 且原 index=2',
      r.status === 200 && r.headers.get('idempotent-replay') === 'true' && r.body.currentIndex === 2);
    s = (await req(base, 'GET', '/api/state')).body;
    check('没有多切（仍 index=2）', s.currentIndex === 2);

    console.log('\n— 选句 / 重播在写入失败时同样不生效 —');
    await req(base, 'POST', '/api/test/write-fault', { enabled: true });
    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-goto-fail', console: 'A', epoch: 1, action: 'goto', index: 0,
    });
    check('故障期 goto → 503 PERSIST_FAILED', r.status === 503 && r.body.code === 'PERSIST_FAILED');
    s = (await req(base, 'GET', '/api/state')).body;
    check('goto 失败后仍 index=2', s.currentIndex === 2);
    await req(base, 'POST', '/api/test/write-fault', { enabled: false });
    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-goto-fail', console: 'A', epoch: 1, action: 'goto', index: 0,
    });
    check('恢复后同号 goto 重试 → 200 index=0', r.status === 200 && r.body.currentIndex === 0);
    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-replay-ok', console: 'A', epoch: 1, action: 'replay', index: 0,
    });
    check('同句 replay（新号）→ 200 replayed=true', r.status === 200 && r.body.replayed === true);

    console.log('\n— 重试按“重试时”的当班控台 / 任期处理 —');
    // 先在 A 当班时造两条落盘失败、未占号的指令
    await req(base, 'POST', '/api/test/write-fault', { enabled: true });
    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-duty-1', console: 'A', epoch: 1, action: 'next',
    });
    check('制造未生效指令 dur-duty-1 → 503', r.status === 503);
    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-duty-2', console: 'A', epoch: 1, action: 'next',
    });
    check('制造第二条未生效指令 dur-duty-2 → 503', r.status === 503);
    await req(base, 'POST', '/api/test/write-fault', { enabled: false });

    // 恢复后 B 接班 → epoch=2
    r = await req(base, 'POST', '/api/takeover', { console: 'B' });
    check('B 接班 → epoch=2', r.status === 200 && r.body.epoch === 2);

    // 仍用旧的 A/epoch1 报文 + 原指令号：按重试时状态被围栏/当班拦截，且这次的回执被保存
    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-duty-1', console: 'A', epoch: 1, action: 'next',
    });
    check('旧当班报文在 B 当班时重试 → 409（NOT_ON_DUTY/STALE_EPOCH）',
      r.status === 409 && (r.body.code === 'NOT_ON_DUTY' || r.body.code === 'STALE_EPOCH'),
      `status=${r.status} code=${r.body?.code}`);
    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-duty-1', console: 'A', epoch: 1, action: 'next',
    });
    check('该 409 已成为首次回执：同号再发 → replay=true 同码',
      r.status === 409 && r.headers.get('idempotent-replay') === 'true');

    // 另一条未占号指令：由“重试时的当班 B”带当前 epoch 用同一原号提交 → 生效
    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-duty-2', console: 'B', epoch: 2, action: 'next',
    });
    check('由重试时当班 B/epoch2 用原号提交 → 200 生效 index=1',
      r.status === 200 && r.body.consoleId === 'B' && r.body.currentIndex === 1,
      `status=${r.status} idx=${r.body?.currentIndex}`);

    if (!isRoot) {
      console.log('\n— 真实文件系统权限故障（chmod，非 root 才有效）—');
      // 回到 A 当班，简化任期
      await req(base, 'POST', '/api/takeover', { console: 'A' });
      const before = (await req(base, 'GET', '/api/state')).body;

      chmodSync(dir, 0o555);
      r = await req(base, 'POST', '/api/command', {
        commandId: 'dur-fs-dir', console: 'A', epoch: before.epoch, action: 'next',
      });
      check('数据目录只读 → 503 PERSIST_FAILED',
        r.status === 503 && r.body.code === 'PERSIST_FAILED', `status=${r.status}`);
      chmodSync(dir, 0o755);

      r = await req(base, 'POST', '/api/command', {
        commandId: 'dur-fs-dir', console: 'A', epoch: before.epoch, action: 'next',
      });
      check('目录权限恢复后原号重试 → 200', r.status === 200, `status=${r.status}`);

      chmodSync(dataFile, 0o444);
      r = await req(base, 'POST', '/api/command', {
        commandId: 'dur-fs-file', console: 'A', epoch: before.epoch, action: 'next',
      });
      check('数据文件只读(chmod444) → 503 PERSIST_FAILED',
        r.status === 503 && r.body.code === 'PERSIST_FAILED', `status=${r.status}`);
      chmodSync(dataFile, 0o644);
      r = await req(base, 'POST', '/api/command', {
        commandId: 'dur-fs-file', console: 'A', epoch: before.epoch, action: 'next',
      });
      check('文件权限恢复后原号重试 → 200', r.status === 200, `status=${r.status}`);
    } else {
      console.log('\n— 跳过 chmod 权限用例（以 root 运行，权限位不拦截 root）—');
    }

    console.log('\n— 重启：位置与已保存回执仍可取回，投影快照接上最后保存字幕 —');
    const finalState = (await req(base, 'GET', '/api/state')).body;
    await stopServer(child, base);
    child = startServer(port, dataFile);
    await waitHealth(base);

    const after = (await req(base, 'GET', '/api/state')).body;
    check('重启后 currentIndex 与重启前一致',
      after.currentIndex === finalState.currentIndex,
      `before=${finalState.currentIndex} after=${after.currentIndex}`);
    check('重启后 revision 一致', after.revision === finalState.revision);
    check('重启后当前字幕文本即最后保存句',
      after.current?.zh === finalState.current?.zh);

    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-fault-api-1', console: 'A', epoch: 999, action: 'next',
    });
    check('重启后成功回执仍可回放（200 + replay + 原 index=2）',
      r.status === 200 && r.headers.get('idempotent-replay') === 'true' && r.body.currentIndex === 2);

    r = await req(base, 'POST', '/api/command', {
      commandId: 'dur-duty-1', console: 'A', epoch: 1, action: 'next',
    });
    check('重启后 409 回执仍原样回放',
      r.status === 409 && r.headers.get('idempotent-replay') === 'true');

    // 新 SSE 连接的 snapshot 就是投影重连/重启后要接上的画面
    const snapFrame = await new Promise((resolvePromise, reject) => {
      const to = setTimeout(() => reject(new Error('snapshot timeout')), 4000);
      fetch(`${base}/api/events`).then(async (res) => {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let sep;
            while ((sep = buf.indexOf('\n\n')) >= 0) {
              const raw = buf.slice(0, sep);
              buf = buf.slice(sep + 2);
              if (!raw.includes('event: snapshot')) continue;
              const dataLine = raw.split('\n').find((l) => l.startsWith('data:'));
              if (!dataLine) continue;
              clearTimeout(to);
              resolvePromise(JSON.parse(dataLine.slice(5).trim()));
              reader.cancel().catch(() => {});
              return;
            }
          }
        } finally {
          clearTimeout(to);
        }
      }).catch((err) => { clearTimeout(to); reject(err); });
    });
    check('SSE snapshot 指向最后保存的 currentIndex',
      snapFrame.currentIndex === after.currentIndex && snapFrame.current?.zh === after.current?.zh,
      `snap=${snapFrame.currentIndex} state=${after.currentIndex}`);
  } catch (err) {
    failed += 1;
    console.error('\x1b[31m持久性验证脚本异常:\x1b[0m', err);
    if (child?.logs?.length) console.error(child.logs.slice(-30).join(''));
  } finally {
    sse?.close();
    await stopServer(child, base);
    try {
      chmodSync(dir, 0o755);
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  console.log(`\n持久性结果：${passed} 通过，${failed} 失败`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
