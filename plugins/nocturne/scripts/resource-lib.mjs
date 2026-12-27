export function harnessRegistration(harnesses) {
  const list = Array.isArray(harnesses) ? harnesses : harnesses && typeof harnesses === 'object'
    ? Object.entries(harnesses).map(([name, registered]) => ({ name, registered })) : [];
  return list.length ? list.map(entry => typeof entry === 'string' ? `${entry}：已登记`
    : `${entry?.name ?? entry?.id ?? 'harness'}：${entry?.registered === false ? '未登记' : '已登记'}`).join('、') : '未知';
}

function line(value) {
  return String(value ?? '').replace(/[\0\r\n]/g, ' ').trim().slice(0, 80) || '未知';
}

const setupLabels = {
  'dedicated-uid': '专用用户 UID', 'cgroup-v2-delegation': 'cgroup v2 委派',
  'apparmor-profile': 'AppArmor 配置', fuse: 'FUSE 文件系统',
  'service-unit': '服务单元', hidepid: '进程隐藏 hidepid（可选）',
};
const setupStates = { present: '已就绪', missing: '缺失', conflict: '冲突' };

export function resourceSpec({ artifact, version, features = [], harnesses }, status) {
  const values = [];
  if (artifact) {
    values.push({ label: '平台包版本', value: line(artifact.version) });
    if (version) {
      values.push({ label: '运行器版本', value: line(version.version) }, { label: '协议', value: line(version.protocols.join('、')) });
      // 资源最多八个读数，留两行给特性，完整列表在沙箱记录里。
      const rows = [];
      for (const name of features) {
        const last = rows.at(-1);
        if (last && last.value.length + name.length < 80) last.value += '、' + name;
        else if (rows.length === 2) { last.value = last.value.slice(0, 79) + '…'; break; }
        else rows.push(rows.length ? { value: name } : { label: '特性', value: name });
      }
      values.push(...rows);
    }
    values.push({ label: '制品核验', value: '已通过' }, { label: 'harness 登记', value: line(harnessRegistration(harnesses)) });
  }
  values.push({ label: '沙箱状态', value: status.message ?? '已就绪' });
  const buttons = [{ label: '重新检查', action: 'recheck' }];
  const resources = [{ name: 'Nocturne', values, buttons }];
  if (status.setupRequirements || status.state === 'needs-setup') {
    const rows = (status.setupRequirements ?? []).map(({ item, state }) => ({
      label: setupLabels[item], value: setupStates[state],
    }));
    if (status.state === 'needs-setup')
      rows.push({ value: status.setupRequirements?.some(({ item, state }) => item !== 'hidepid' && state === 'conflict')
        ? '/usr/lib/coda/nocturne 或上级目录不归 root、是符号链接、别人可改，或有其他冲突时，管理员先处理；只是内容损坏，机主确认系统初始化即可'
        : '请机主在这台机器的「系统初始化」里确认，Coda 会安装并配置好' });
    resources.push({ name: '系统初始化', values: rows, buttons });
  }
  return { type: 'nocturne', title: 'Nocturne', resources };
}
