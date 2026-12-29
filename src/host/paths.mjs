// 定位 ZCode 可执行文件与用户数据目录。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Linux 候选路径，环境变量优先
function candidates(explicit) {
  const list = [];
  if (explicit) list.push(explicit);
  if (process.env.ZCPERSONAL_ZCODE_PATH) list.push(process.env.ZCPERSONAL_ZCODE_PATH);
  list.push(
    '/opt/ZCode/zcode',
    '/usr/lib/zcode/zcode',
    path.join(os.homedir(), '.local/share/zcode/zcode'),
    '/usr/bin/zcode',
    '/usr/sbin/zcode',
  );
  return list;
}

export function resolveZcodeExecutable(explicit) {
  for (const c of candidates(explicit)) {
    try {
      const st = fs.statSync(c);
      if (!st.isFile()) continue;
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      // 候选不存在或不可执行，看下一个
    }
  }
  throw new Error('ZCODE_NOT_FOUND: 未找到 ZCode 可执行文件，可用 --zcode-path 或环境变量 ZCPERSONAL_ZCODE_PATH 指定');
}

// 安装目录：用于 file:// 页面注入白名单。先解析真实路径，/usr/bin/zcode 这类软链才能得到 /opt/ZCode
export function installDirFromExe(exe) {
  let real = exe;
  try {
    real = fs.realpathSync(exe);
  } catch {
    // 解析不了就按原路径算
  }
  return path.dirname(path.dirname(real));
}

// 本项目的数据目录（配置文件、运行状态文件、日志）：默认跟 ZCode 的数据目录走。
// ZCPERSONAL_DATA_ROOT 只给无头回归测试用，让测试用自己的临时目录，不碰用户真实的配置。
export function resolveDataRootDir() {
  return process.env.ZCPERSONAL_DATA_ROOT || process.env.ZCODE_DATA_BASE_DIR || path.join(os.homedir(), '.zcode');
}
