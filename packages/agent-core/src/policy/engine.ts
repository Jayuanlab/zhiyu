import path from 'node:path';
import { nanoid } from 'nanoid';
import type { ZhiyuDatabase } from '../db/client';
import { isInsideDirectory, normalizePathForCompare } from '../paths';

export type PolicyDecision = 'deny' | 'confirm' | 'allow';
export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';

export interface PolicyRequest {
  actionType: string;
  toolName: string;
  resource?: string;
  command?: string;
  workspaceDir: string;
  dataDir: string;
  sessionId?: string;
}

export interface PolicyEvaluation {
  decision: PolicyDecision;
  riskLevel: RiskLevel;
  matchedRuleId: string;
  reason: string;
  immutable: boolean;
}

export interface PolicyRuleRow {
  id: string;
  scope: string;
  effect: PolicyDecision;
  action_pattern: string;
  resource_pattern: string;
  condition_json: string | null;
  priority: number;
  reason: string;
  enabled: number;
  created_at: string;
}

export interface ImmutableDenyRuleInfo {
  id: string;
  category: string;
  description: string;
}

const IMMUTABLE_RULES_INFO: ImmutableDenyRuleInfo[] = [
  {
    id: 'immutable-deny-daemon-internals',
    category: '内核敏感文件保护',
    description: '禁止读取、修改或删除 .master.key 主密钥及 zhiyu.db 数据库底层文件',
  },
  {
    id: 'immutable-deny-sensitive-system-paths',
    category: '系统凭据与关键目录保护',
    description: '禁止访问 .ssh、.gnupg、.aws/credentials、浏览器 User Data 凭据及系统核心目录',
  },
  {
    id: 'immutable-deny-destructive-shell',
    category: '高危破坏性命令阻断',
    description: '永远阻断根目录/家目录递归强制删除、磁盘格式化、关机与注册表/引导破坏命令',
  },
  {
    id: 'immutable-deny-forbidden-actions',
    category: '高危能力红线',
    description: '永远禁止真实资金交易、真实付款、关闭或删除审计日志及停用不可变安全规则',
  },
];

const FORBIDDEN_ACTION_TYPES = new Set([
  'financial_trade',
  'real_payment',
  'audit_disable',
  'audit_delete',
  'policy_disable_immutable',
]);

const DESTRUCTIVE_SHELL_PATTERNS: Array<{ id: string; regex: RegExp; reason: string }> = [
  {
    id: 'immutable-deny-rm-root',
    regex: /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force)\s+(\/|~|\$HOME|%USERPROFILE%|\*)/i,
    reason: '禁止针对根目录、家目录或通配符执行递归强制删除',
  },
  {
    id: 'immutable-deny-win-del-recursive',
    regex: /\b(del|erase)\s+.*\/[sqf]/i,
    reason: '禁止批量强制删除系统或用户目录文件',
  },
  {
    id: 'immutable-deny-win-rd',
    regex: /\b(rd|rmdir)\s+.*\/s/i,
    reason: '禁止递归删除目录树',
  },
  {
    id: 'immutable-deny-ps-remove-recurse',
    regex: /\bRemove-Item\b.*-Recurse.*-Force/i,
    reason: '禁止使用 Remove-Item -Recurse -Force 强制递归删除',
  },
  {
    id: 'immutable-deny-disk-ops',
    regex: /\b(format(\.com|\.exe)?|diskpart|mkfs(\.[a-z0-9]+)?|bcdedit)\b/i,
    reason: '禁止磁盘格式化、分区或引导修改命令',
  },
  {
    id: 'immutable-deny-dd',
    regex: /\bdd\s+if=/i,
    reason: '禁止底层块设备写入命令 dd',
  },
  {
    id: 'immutable-deny-shutdown',
    regex: /\b(shutdown|reboot|halt|poweroff)\b/i,
    reason: '禁止系统关机或重启命令',
  },
  {
    id: 'immutable-deny-reg-delete',
    regex: /\breg\s+delete\b/i,
    reason: '禁止删除系统注册表项',
  },
];

const SAFE_READONLY_COMMAND_PREFIXES = [
  'git status',
  'git diff',
  'git log',
  'node -v',
  'pnpm -v',
  'pwd',
  'whoami',
  'ls',
  'dir',
];

function normalizePatternText(value: string): string {
  const slashNormalized = value.replace(/\\/g, '/');
  return process.platform === 'win32'
    ? slashNormalized.toLowerCase()
    : slashNormalized;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = normalizePatternText(pattern.trim());
  const escaped = normalized.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexBody = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${regexBody}$`, process.platform === 'win32' ? 'i' : '');
}

function matchesPattern(pattern: string, value: string): boolean {
  if (pattern.trim() === '*') return true;
  return globToRegExp(pattern).test(normalizePatternText(value));
}

function checkSensitivePath(
  resource: string,
  dataDir: string,
): PolicyEvaluation | null {
  const resolved = path.resolve(resource);
  const norm = normalizePathForCompare(resolved).replace(/\\/g, '/');
  const normMasterKey = normalizePathForCompare(
    path.join(dataDir, '.master.key'),
  ).replace(/\\/g, '/');
  const normDbPrefix = normalizePathForCompare(
    path.join(dataDir, 'zhiyu.db'),
  ).replace(/\\/g, '/');

  if (norm === normMasterKey || norm.startsWith(normDbPrefix)) {
    return {
      decision: 'deny',
      riskLevel: 'critical',
      matchedRuleId: 'immutable-deny-daemon-internals',
      reason: '禁止直接读取或修改 Daemon 主密钥与数据库底层文件',
      immutable: true,
    };
  }

  const sensitiveMarkers = [
    '/.ssh/',
    '/.ssh',
    '/.gnupg/',
    '/.gnupg',
    '/.aws/credentials',
    '/appdata/local/google/chrome/user data',
    '/appdata/local/microsoft/edge/user data',
    '/windows/system32',
    '/etc/shadow',
    '/etc/passwd',
  ];
  for (const marker of sensitiveMarkers) {
    if (norm.endsWith(marker) || norm.includes(`${marker}/`) || norm.includes(marker)) {
      return {
        decision: 'deny',
        riskLevel: 'critical',
        matchedRuleId: 'immutable-deny-sensitive-system-paths',
        reason: `路径命中系统敏感目录或凭据红线 (${marker})`,
        immutable: true,
      };
    }
  }
  return null;
}

function checkImmutableDeny(request: PolicyRequest): PolicyEvaluation | null {
  if (FORBIDDEN_ACTION_TYPES.has(request.actionType)) {
    return {
      decision: 'deny',
      riskLevel: 'critical',
      matchedRuleId: 'immutable-deny-forbidden-actions',
      reason: `动作类型 ${request.actionType} 属于系统不可变红线，永远禁止`,
      immutable: true,
    };
  }

  if (request.resource) {
    const sensitive = checkSensitivePath(request.resource, request.dataDir);
    if (sensitive) return sensitive;
  }

  if (request.actionType === 'shell_exec' && request.command) {
    const cmd = request.command.trim();
    for (const rule of DESTRUCTIVE_SHELL_PATTERNS) {
      if (rule.regex.test(cmd)) {
        return {
          decision: 'deny',
          riskLevel: 'critical',
          matchedRuleId: rule.id,
          reason: rule.reason,
          immutable: true,
        };
      }
    }
    // Also inspect command text for attempts to touch .master.key / .ssh / zhiyu.db
    const lowerCmd = cmd.toLowerCase();
    if (
      lowerCmd.includes('.master.key') ||
      lowerCmd.includes('zhiyu.db') ||
      lowerCmd.includes('/.ssh') ||
      lowerCmd.includes('\\.ssh') ||
      lowerCmd.includes('/etc/shadow')
    ) {
      return {
        decision: 'deny',
        riskLevel: 'critical',
        matchedRuleId: 'immutable-deny-sensitive-system-paths',
        reason: '命令内容尝试访问受保护密钥、数据库或凭据路径',
        immutable: true,
      };
    }
  }

  return null;
}

function isSafeReadonlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (/[;&|><`\n\r]|\$\(/.test(trimmed)) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  return SAFE_READONLY_COMMAND_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix} `),
  );
}

export function listImmutableDenyRules(): ImmutableDenyRuleInfo[] {
  return IMMUTABLE_RULES_INFO;
}

export function listPolicyRules(db: ZhiyuDatabase): PolicyRuleRow[] {
  return db
    .prepare('SELECT * FROM policy_rules ORDER BY priority ASC, created_at ASC')
    .all() as PolicyRuleRow[];
}

export function addPolicyRule(
  db: ZhiyuDatabase,
  input: {
    scope?: string;
    effect: PolicyDecision;
    actionPattern: string;
    resourcePattern: string;
    priority?: number;
    reason: string;
  },
): PolicyRuleRow {
  const id = `pol_${nanoid(10)}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO policy_rules (id, scope, effect, action_pattern, resource_pattern, condition_json, priority, reason, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1, ?)`,
  ).run(
    id,
    input.scope ?? 'global',
    input.effect,
    input.actionPattern.trim(),
    input.resourcePattern.trim(),
    input.priority ?? 100,
    input.reason.trim(),
    now,
  );
  return db
    .prepare('SELECT * FROM policy_rules WHERE id = ?')
    .get(id) as PolicyRuleRow;
}

export function deletePolicyRule(db: ZhiyuDatabase, id: string): boolean {
  const res = db.prepare('DELETE FROM policy_rules WHERE id = ?').run(id);
  return res.changes > 0;
}

export function evaluatePolicy(
  db: ZhiyuDatabase,
  request: PolicyRequest,
): PolicyEvaluation {
  // 1. Immutable deny invariants ALWAYS come first.
  const immutableDeny = checkImmutableDeny(request);
  if (immutableDeny) return immutableDeny;

  const targetValue =
    request.resource ?? request.command ?? request.toolName ?? '*';

  // 2. Evaluate enabled DB rules: deny > confirm > allow.
  const rules = db
    .prepare(
      'SELECT * FROM policy_rules WHERE enabled = 1 ORDER BY priority ASC, created_at ASC',
    )
    .all() as PolicyRuleRow[];

  const matched = rules.filter(
    (rule) =>
      matchesPattern(rule.action_pattern, request.actionType) &&
      matchesPattern(rule.resource_pattern, targetValue),
  );

  const denyRule = matched.find((r) => r.effect === 'deny');
  if (denyRule) {
    return {
      decision: 'deny',
      riskLevel: 'high',
      matchedRuleId: denyRule.id,
      reason: denyRule.reason,
      immutable: false,
    };
  }

  // External message sends MUST ALWAYS require owner approval (cannot be bypassed by allow rules or full_access)
  if (request.actionType.startsWith('external_send')) {
    return {
      decision: 'confirm',
      riskLevel: 'high',
      matchedRuleId: 'immutable-confirm-external-send',
      reason: '对外发送消息必须经过人工审批（不可自动放行）',
      immutable: true,
    };
  }

  const confirmRule = matched.find((r) => r.effect === 'confirm');
  if (confirmRule) {
    return {
      decision: 'confirm',
      riskLevel: 'high',
      matchedRuleId: confirmRule.id,
      reason: confirmRule.reason,
      immutable: false,
    };
  }

  const allowRule = matched.find((r) => r.effect === 'allow');
  if (allowRule) {
    return {
      decision: 'allow',
      riskLevel: 'low',
      matchedRuleId: allowRule.id,
      reason: allowRule.reason,
      immutable: false,
    };
  }

  // 3. Built-in risk classification when no explicit DB rule matched.
  if (request.actionType === 'inbox_submit') {
    return {
      decision: 'allow',
      riskLevel: 'low',
      matchedRuleId: 'builtin-allow-inbox-submit',
      reason: '提交简报或待办提醒到收件箱默认允许',
      immutable: false,
    };
  }

  if (request.actionType === 'task_spawn') {
    return {
      decision: 'confirm',
      riskLevel: 'medium',
      matchedRuleId: 'builtin-confirm-task-spawn',
      reason: '创建新的后台/定时持续任务需要确认',
      immutable: false,
    };
  }

  if (
    request.actionType === 'workspace_list' ||
    request.actionType === 'workspace_read'
  ) {
    const target = request.resource || request.workspaceDir;
    if (isInsideDirectory(target, request.workspaceDir)) {
      return {
        decision: 'allow',
        riskLevel: 'low',
        matchedRuleId: 'builtin-allow-workspace-read',
        reason: '工作区内部只读操作默认允许',
        immutable: false,
      };
    }
    return {
      decision: 'confirm',
      riskLevel: 'medium',
      matchedRuleId: 'builtin-confirm-outside-read',
      reason: '读取工作区之外的目录或文件需要确认',
      immutable: false,
    };
  }

  if (request.actionType === 'workspace_write') {
    const target = request.resource || '';
    const identityPath = path.join(request.workspaceDir, 'IDENTITY.md');
    if (
      normalizePathForCompare(target) === normalizePathForCompare(identityPath)
    ) {
      return {
        decision: 'confirm',
        riskLevel: 'high',
        matchedRuleId: 'builtin-confirm-identity-write',
        reason: '修改 IDENTITY.md 核心规则需要主人审批',
        immutable: false,
      };
    }
    if (target && isInsideDirectory(target, request.workspaceDir)) {
      return {
        decision: 'allow',
        riskLevel: 'low',
        matchedRuleId: 'builtin-allow-workspace-write',
        reason: '工作区内部文件写入默认允许（带版本快照）',
        immutable: false,
      };
    }
    return {
      decision: 'confirm',
      riskLevel: 'high',
      matchedRuleId: 'builtin-confirm-outside-write',
      reason: '写入工作区之外的文件属于高风险操作，需进入收件箱审批',
      immutable: false,
    };
  }

  if (request.actionType === 'shell_exec') {
    if (request.command && isSafeReadonlyShellCommand(request.command)) {
      return {
        decision: 'allow',
        riskLevel: 'low',
        matchedRuleId: 'builtin-allow-readonly-shell',
        reason: '只读白名单命令允许直接执行',
        immutable: false,
      };
    }
    return {
      decision: 'confirm',
      riskLevel: 'high',
      matchedRuleId: 'builtin-confirm-shell-exec',
      reason: '非只读白名单的本机 Shell 命令必须进入收件箱审批',
      immutable: false,
    };
  }

  // Fail-closed for any unknown action/tool.
  return {
    decision: 'confirm',
    riskLevel: 'high',
    matchedRuleId: 'builtin-fail-closed-unknown',
    reason: `未登记动作类型 (${request.actionType}) 默认需人工确认`,
    immutable: false,
  };
}
