#!/usr/bin/env node
// Smoke check for Wanna Learn (hackathon demo).
// Usage: node scripts/smoke.mjs [baseUrl]
// Default baseUrl: https://wanna-learn-alpha.vercel.app
// Requires Node >= 18 (global fetch). No dependencies.
// Exit code 1 if any check fails.

const baseUrl = (process.argv[2] || "https://wanna-learn-alpha.vercel.app").replace(/\/+$/, "");
const TIMEOUT_MS = 15_000;

let failures = 0;

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal, redirect: "follow" });
  } finally {
    clearTimeout(timer);
  }
}

function report(ok, label, status, detail = "") {
  const mark = ok ? "PASS" : "FAIL";
  if (!ok) failures += 1;
  const suffix = detail ? ` ${detail}` : "";
  const statusText = status != null ? ` -> ${status}` : "";
  console.log(`${mark} ${label}${statusText}${suffix}`);
}

async function check(label, fn) {
  try {
    await fn();
  } catch (err) {
    const name = err && err.name ? err.name : "Error";
    const message = err && err.message ? err.message : String(err);
    report(false, label, null, `(${name}: ${message})`);
  }
}

console.log(`Base URL: ${baseUrl}`);

await check("GET /", async () => {
  const res = await fetchWithTimeout(`${baseUrl}/`);
  await res.text().catch(() => "");
  report(res.status === 200, "GET /", res.status, res.status === 200 ? "" : "(expected 200)");
});

await check("GET /login", async () => {
  const res = await fetchWithTimeout(`${baseUrl}/login`);
  const body = await res.text().catch(() => "");
  const hasBrand = body.includes("Wanna Learn");
  const hasForm = body.toLowerCase().includes("<form");
  const ok = res.status === 200 && hasBrand && hasForm;
  const detail =
    res.status !== 200
      ? "(expected 200)"
      : !hasBrand
        ? '("Wanna Learn" missing)'
        : !hasForm
          ? "(<form> missing)"
          : "";
  report(ok, "GET /login", res.status, detail);
});

await check("GET /api/ai-config", async () => {
  const res = await fetchWithTimeout(`${baseUrl}/api/ai-config`);
  const body = await res.text().catch(() => "");
  let isJson = false;
  try {
    JSON.parse(body);
    isJson = true;
  } catch {
    isJson = false;
  }
  const ok = (res.status === 401 || res.status === 503) && isJson;
  const detail =
    res.status === 404 || res.status === 500
      ? "(forbidden status)"
      : !isJson
        ? "(expected JSON body)"
        : res.status !== 401 && res.status !== 503
          ? "(expected 401 or 503)"
          : "";
  report(ok, "GET /api/ai-config", res.status, detail);
});

async function checkPostEmpty(label, path) {
  await check(label, async () => {
    const res = await fetchWithTimeout(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    await res.text().catch(() => "");
    const allowed = res.status === 401 || res.status === 503 || res.status === 400;
    const forbidden = res.status === 404 || res.status === 500;
    report(allowed && !forbidden, label, res.status, allowed ? "" : "(expected 401/503/400, not 404/500)");
  });
}

await checkPostEmpty("POST /api/ingest/text {}", "/api/ingest/text");
await checkPostEmpty("POST /api/quizzes/generate {}", "/api/quizzes/generate");

await check("GET /api/exams/nonexistent-id", async () => {
  const res = await fetchWithTimeout(`${baseUrl}/api/exams/nonexistent-id`);
  await res.text().catch(() => "");
  const allowed = res.status === 401 || res.status === 404;
  report(allowed && res.status !== 500, "GET /api/exams/nonexistent-id", res.status, allowed ? "" : "(expected 401 or 404, not 500)");
});

if (failures > 0) {
  console.log(`FAIL smoke: ${failures} check(s) failed`);
  process.exit(1);
}

console.log("PASS smoke: all checks passed");
