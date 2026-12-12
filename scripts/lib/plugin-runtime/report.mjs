const STATUS = { pass: '✓', fail: '✗', unverified: '?' };
const LABELS = { manifest: '清单', module: '模块', resources: '资源', agent: 'Agent 握手', live: 'Agent 会话', 'sealed-boundary': 'ACP/MCP 边界', 'sealed-model': '模型请求', cleanup: '清理' };

export function report(dir) {
  const results = [];
  return {
    scope(level, subject = '') {
      const add = status => (rule, message) => results.push({ level, subject, status, rule, message });
      return {
        pass: add('pass'), fail: add('fail'), unverified: add('unverified'),
        get ok() { return !results.some(item => item.level === level && item.subject === subject && item.status !== 'pass'); },
        get failed() { return results.some(item => item.level === level && item.subject === subject && item.status === 'fail'); },
      };
    },
    finish(pluginId) {
      const summary = { pass: 0, fail: 0, unverified: 0 };
      for (const { status } of results) summary[status]++;
      return { ok: summary.fail === 0 && summary.unverified === 0, dir, pluginId, results, summary };
    },
  };
}

export function formatReport({ ok, dir, pluginId, results, summary }) {
  const lines = [pluginId ? `插件 ${pluginId}（${dir}）` : dir];
  for (const [level, items] of Object.entries(Object.groupBy(results, item => item.level))) {
    for (const [subject, group] of Object.entries(Object.groupBy(items, item => item.subject))) {
      lines.push('', subject ? `${LABELS[level]} · ${subject}` : LABELS[level]);
      for (const { status, message } of group) lines.push(`  ${STATUS[status]} ${message}`);
    }
  }
  lines.push('', `结果：${ok ? '通过' : '不通过'}（通过 ${summary.pass}，失败 ${summary.fail}，未验证 ${summary.unverified}）`);
  return lines.join('\n');
}
