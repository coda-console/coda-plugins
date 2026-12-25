// 测试运行器的 reporter：每个测试文件用了多少秒，一行一个，最慢的在前。scripts/ci-durations.json 的数字从 CI 日志里的这些行来。
export default async function* fileDurations(events) {
  const files = [];
  for await (const { type, data } of events) if (type === 'test:summary' && data.file) files.push([data.duration_ms / 1000, data.file]);
  for (const [seconds, file] of files.sort((a, b) => b[0] - a[0])) yield `[文件耗时] ${seconds.toFixed(1)} ${file.replace(`${process.cwd()}/`, '')}\n`;
}
