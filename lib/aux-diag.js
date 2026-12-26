/**
 * aux 诊断日志：写在 clock 同目录的 aux-debug.log，超过 200KB 就轮转（不停写）。
 * 从 index.js 的 makeDiag 原样搬出（M8 拆模块）。
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname } from 'node:path';

/** 启动与注入的自检日志：写在 clock 同目录的 aux-debug.log，超过 200KB 就不再写。 */
export function makeDiag(file) {
  const LIMIT = 200 * 1024;
  return (msg) => {
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      // 到上限就轮转，**不停写**（2026-12-05 修：原来是到顶直接 return，
      // 结果是诊断能力悄悄死掉——两天没有任何日志，谁也不知道）。
      let size = 0;
      try {
        size = statSync(file).size;
      } catch {
        size = 0;
      }
      if (size > LIMIT) {
        const backup = `${file}.1`;
        try {
          if (existsSync(backup)) unlinkSync(backup);
        } catch {
          /* 删不掉旧的就算了 */
        }
        try {
          renameSync(file, backup);
          appendFileSync(file, `${new Date().toISOString()} ---- rotated from ${backup} ----\n`, 'utf8');
        } catch {
          /* 轮转失败也不能挡住这次写入 */
        }
      }
      appendFileSync(file, `${new Date().toISOString()} ${msg}\n`, 'utf8');
    } catch {
      /* 诊断日志写不了不影响插件 */
    }
  };
}
