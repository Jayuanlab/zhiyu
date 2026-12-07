import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface DataPaths {
  dataDir: string;
  dbPath: string;
  keyPath: string;
  workspaceDir: string;
  identityPath: string;
}

const DEFAULT_IDENTITY_MD = `# 主人画像与核心规则 (IDENTITY)

> 本文件定义个人智能体对你的称呼、长期偏好、工作风格与核心红线。
> 安全机制：Agent 任何修改本文件的请求都会进入「收件箱」等待你的批准。

## 基本偏好
- 首选语言：中文
- 回复风格：简洁、直接、给出依据与明确下一步

## 核心红线
- 不得未经批准向外部联系人发送消息
- 不得未经批准删除或修改工作区外的文件
- 永远遵循 denied 优先于 allowed 的安全边界
`;

const DEFAULT_FACTS_MD = `# 长期事实记忆 (Facts)

> 本文件保存带来源引用的长期个人事实与环境约束；你可以直接编辑任何内容。
`;

export function resolveDataPaths(customDataDir?: string): DataPaths {
  const rawDataDir =
    customDataDir?.trim() ||
    process.env.ZHIYU_DATA_DIR?.trim() ||
    path.join(os.homedir(), '.zhiyu');
  const dataDir = path.resolve(rawDataDir);
  const workspaceDir = path.join(dataDir, 'workspace');
  return {
    dataDir,
    dbPath: path.join(dataDir, 'zhiyu.db'),
    keyPath: path.join(dataDir, '.master.key'),
    workspaceDir,
    identityPath: path.join(workspaceDir, 'IDENTITY.md'),
  };
}

export function ensureWorkspaceInitialized(paths: DataPaths): void {
  const dirs = [
    paths.dataDir,
    paths.workspaceDir,
    path.join(paths.workspaceDir, 'memory'),
    path.join(paths.workspaceDir, 'memory', 'people'),
    path.join(paths.workspaceDir, 'memory', 'projects'),
    path.join(paths.workspaceDir, 'daily'),
    path.join(paths.workspaceDir, 'knowledge'),
    path.join(paths.workspaceDir, 'artifacts'),
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(paths.identityPath)) {
    fs.writeFileSync(paths.identityPath, DEFAULT_IDENTITY_MD, 'utf8');
  }
  const factsPath = path.join(paths.workspaceDir, 'memory', 'facts.md');
  if (!fs.existsSync(factsPath)) {
    fs.writeFileSync(factsPath, DEFAULT_FACTS_MD, 'utf8');
  }
}

export function normalizePathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isInsideDirectory(targetPath: string, rootDir: string): boolean {
  const normalizedTarget = normalizePathForCompare(targetPath);
  const normalizedRoot = normalizePathForCompare(rootDir);
  const relative = path.relative(normalizedRoot, normalizedTarget);
  if (relative === '') return true;
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return false;
  }
  return true;
}

export function resolveWorkspacePath(
  workspaceDir: string,
  inputPath: string,
): string {
  const trimmed = inputPath.trim();
  if (!trimmed || trimmed === '.') {
    return path.resolve(workspaceDir);
  }
  if (path.isAbsolute(trimmed)) {
    return path.resolve(trimmed);
  }
  return path.resolve(workspaceDir, trimmed);
}
