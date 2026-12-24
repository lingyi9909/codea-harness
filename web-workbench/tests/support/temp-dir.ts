/**
 * 测试临时目录统一辅助（R10）。
 *
 * 背景：macOS 的 os.tmpdir() 默认返回 /var/folders/...（指向 /private/var/folders/... 的符号链接），
 * 而工作台目录校验、SceneConfigStore 与 SQLite 仓储使用 realpath 归一化路径。
 * 若测试夹具直接使用未归一化的 tmpdir()，会出现“配置目录与注册目录不一致”的假失败。
 * 标准测试入口统一通过本函数创建真实路径，无需人工设置 TMPDIR。
 */
import {mkdtemp, realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

/** 创建并返回已完成符号链接归一化的临时目录。 */
export async function realTempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}
