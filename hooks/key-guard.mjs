import { readFileSync } from 'node:fs';

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function main() {
  try {
    const raw = readStdin();
    if (!raw.trim()) return;
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }
    const name = event.hook_event_name;
    if (name === 'PreToolUse' || name === 'PostToolUse') {
      return;
    }
  } catch {
    // no opinion on internal errors
  }
}

main();