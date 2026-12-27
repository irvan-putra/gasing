#!/usr/bin/env node
// Measures what the AlphaQubit page runs in a real browser, against the source.
//
//     node tools/coverage.mjs
//
// The page is a React app built by Vite, so there is nothing to serve: this starts the dev
// server, waits for it, and loads it. The dev server serves each module as itself, which is
// the point - a V8 range then lands on App.tsx or components/Diagrams.tsx rather than on a
// minified bundle whose ranges mean nothing.
//
// The three.js scene is measured separately and reported separately: headless Chrome has no
// GPU, so a scene that cannot render is not a scene that ran zero lines.
//
// Needs Node 22 or newer (the CDP client is the global WebSocket) and a Chrome/Chromium
// binary (CHROME_PATH overrides the search).

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { collect } = require('./v8-coverage.cjs');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 5199);
const BASE = `http://127.0.0.1:${PORT}/`;

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
}

async function waitForServer(url, timeoutMs = 60000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function evaluate(cdp, sessionId, expression) {
  const result = await cdp.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    sessionId
  );
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result.value;
}

const vite = spawn('npx', ['vite', '--port', String(PORT), '--strictPort'], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let viteLog = '';
vite.stdout.on('data', (d) => (viteLog += d.toString()));
vite.stderr.on('data', (d) => (viteLog += d.toString()));

let result;
try {
  if (!(await waitForServer(BASE))) {
    console.error('vite did not come up:\n' + viteLog);
    process.exit(1);
  }
  result = await collect({
    url: BASE,
    settleMs: 2500,
    chromeArgs: ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'],
    setup: async ({ cdp, sessionId }) => {
      const mounted = JSON.parse(
        await evaluate(
          cdp,
          sessionId,
          `(async function () {
            for (let i = 0; i < 60; i++) {
              const root = document.getElementById("root");
              if (root && root.children.length > 0) break;
              await new Promise((r) => setTimeout(r, 100));
            }
            const root = document.getElementById("root");
            return JSON.stringify({
              children: root ? root.children.length : -1,
              text: (document.body.innerText || "").trim().slice(0, 80),
              canvases: document.querySelectorAll("canvas").length
            });
          })()`
        )
      );
      check('the app mounts into the root div', mounted.children > 0, JSON.stringify(mounted));
      check('the page has text', mounted.text.length > 0, JSON.stringify(mounted));

      const walked = JSON.parse(
        await evaluate(
          cdp,
          sessionId,
          `(async function () {
            const labels = ["Introduction", "The Surface Code", "The Science", "Impact", "Authors"];
            let clicked = 0;
            for (const label of labels) {
              const link = [...document.querySelectorAll("nav a, a")]
                .find((a) => a.textContent.trim() === label);
              if (link) { link.click(); clicked += 1; await new Promise((r) => setTimeout(r, 80)); }
            }
            const menu = document.querySelector("nav button");
            if (menu) { menu.click(); clicked += 1; await new Promise((r) => setTimeout(r, 80)); }
            return JSON.stringify({ clicked, sections: document.querySelectorAll("section").length });
          })()`
        )
      );
      check('the navigation responds', walked.clicked > 0, JSON.stringify(walked));
      check('the sections are on the page', walked.sections > 0, JSON.stringify(walked));

      const diagram = JSON.parse(
        await evaluate(
          cdp,
          sessionId,
          `(async function () {
            const buttons = [...document.querySelectorAll("section button, .diagram button")];
            let clicked = 0;
            for (const button of buttons.slice(0, 6)) {
              button.click();
              clicked += 1;
              await new Promise((r) => setTimeout(r, 120));
            }
            return JSON.stringify({ available: buttons.length, clicked });
          })()`
        )
      );
      check('the diagram controls respond', diagram.clicked > 0, JSON.stringify(diagram));
    },
  });
} finally {
  vite.kill('SIGTERM');
}

for (const { name, ok, detail } of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' :: got ' + detail}`);
}

// Only this repository's own modules: the dev server also serves dependencies.
const own = (url) => {
  try {
    const parsed = new URL(url);
    return parsed.hostname === '127.0.0.1' && !parsed.pathname.startsWith('/node_modules/')
      && /\.(tsx|ts|jsx|js)$/.test(parsed.pathname);
  } catch {
    return false;
  }
};
const totals = new Map();
for (const entry of result.scripts) {
  if (!entry.url || !own(entry.url)) continue;
  let covered = 0;
  let total = 0;
  for (const fn of entry.functions) {
    for (const range of fn.ranges) {
      total += 1;
      if (range.count > 0) covered += 1;
    }
  }
  const previous = totals.get(entry.url) || { covered: 0, total: 0 };
  totals.set(entry.url, { covered: previous.covered + covered, total: previous.total + total });
}
const files = [...totals.entries()]
  .map(([url, counts]) => ({ url, ...counts }))
  .sort((a, b) => a.url.localeCompare(b.url));
const covered = files.reduce((n, f) => n + f.covered, 0);
const total = files.reduce((n, f) => n + f.total, 0);
console.log(`browser coverage (gasing): ${files.length} modules, ranges ${covered}/${total}`);
for (const f of files) console.log(`  ${new URL(f.url).pathname} ${f.covered}/${f.total}`);
const scene = files.find((f) => f.url.includes('QuantumScene'));
if (scene) {
  console.log(`three.js scene: ${scene.covered}/${scene.total} ranges (needs WebGL; headless uses software GL)`);
} else {
  console.log('three.js scene: not loaded at all in this run');
}
for (const error of result.consoleErrors) console.error(`page error: ${error}`);

process.exit(checks.every((c) => c.ok) ? 0 : 1);
