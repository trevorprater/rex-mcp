// A subprocess fixture. Never connect to a Rex server or run the supplied arguments.
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const args = process.argv.slice(2);
switch (args[0]) {
  case undefined:
    break;
  case '--autostart=false':
    if (!isDeepStrictEqual(args, ['--autostart=false', 'server', 'status', '--json'])) {
      process.exitCode = 64;
      break;
    }
    console.log(JSON.stringify({
      rex_version: '1.0.1',
      session_count: 7,
      extra: 'omit-this-field',
    }));
    break;
  case 'inspect':
    console.log(JSON.stringify({
      args: args.slice(1),
      cwd: basename(process.cwd()),
      tty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      leaked: ['CONTROL_PLANE_API_KEY', 'OPENAI_API_KEY', 'TEST_PRIVATE_VALUE']
        .some((key) => Object.hasOwn(process.env, key)),
    }));
    break;
  case 'echo':
    process.stdin.pipe(process.stdout);
    break;
  case 'tty-input': {
    let input = '';
    process.stdin.setEncoding('utf8').on('data', (chunk) => { input += chunk; });
    process.stdin.on('end', () => console.log('Received ' + JSON.stringify(input)));
    break;
  }
  case 'large':
    process.stdout.write('a'.repeat(32_000) + 'out');
    process.stderr.write('b'.repeat(32_000) + 'err');
    break;
  case 'large-json':
    process.stdout.write(JSON.stringify({ session_id: 'first', text: '📦'.repeat(18_000) }));
    break;
  case 'overflow':
    process.stdout.write('z'.repeat(1_048_576) + 'final');
    break;
  case 'ignore-term':
    process.on('SIGTERM', () => {});
    process.stdout.write('ready');
    setTimeout(() => { process.exitCode = 9; }, 12_000);
    break;
  case 'wait':
    // Also bound the fixture if a test aborts before sending rex_cli_stop.
    setTimeout(() => { process.exitCode = 9; }, 12_000);
    break;
  case 'fail':
    process.stderr.write('fixture failure');
    process.exitCode = 17;
    break;
  default:
    process.exitCode = 64;
}
