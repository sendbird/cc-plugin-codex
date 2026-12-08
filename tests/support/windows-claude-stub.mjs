/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
// Fake Claude for the Windows integration test. windows-claude-shim.exe runs
// this file with node.exe. The prompt arrives on stdin.
const args = process.argv.slice(2);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  if (args.includes("--version")) {
    process.stdout.write("2.1.283 (Claude Code)\n");
    return;
  }
  if (args.includes("auth") && args.includes("status")) {
    process.stdout.write("authenticated\n");
    return;
  }
  if (!args.includes("-p")) {
    process.stderr.write(`unexpected arguments: ${JSON.stringify(args)}\n`);
    process.exitCode = 2;
    return;
  }

  const prompt = await readStdin();
  const delay = Number((prompt.match(/\bdelay=(\d+)\b/) || [])[1] || 50);
  const sessionId = `stub-${process.pid}`;
  const resultText = `completed:${prompt.trim()}`;
  process.stdout.write(
    `${JSON.stringify({
      type: "stream_event",
      session_id: sessionId,
      event: { delta: { type: "text_delta", text: resultText } },
    })}\n`
  );
  await sleep(delay);
  process.stdout.write(
    `${JSON.stringify({
      type: "result",
      session_id: sessionId,
      result: resultText,
    })}\n`
  );
}

main().catch((error) => {
  process.stderr.write(`${error && error.stack || error}\n`);
  process.exitCode = 1;
});
