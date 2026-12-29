// 宿主入口
import { noteStartupError, run } from './main.mjs';

run(process.argv.slice(2)).then((code) => {
  if (typeof code === 'number') process.exit(code);
}).catch((err) => {
  noteStartupError(err?.message || String(err));
  console.error('[zcper]', err?.message || err);
  process.exit(1);
});
