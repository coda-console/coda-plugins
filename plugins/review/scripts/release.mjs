// 「处理评审意见」选「不改，带问题放行」（../.coda/workflows/pull-request.bpmn）：放行理由必填（step.mjs 的 releaseReason，与简易开发共用）。
// 空白理由不放行，带着原因回到那张卡；有理由就交给放行出口。TOKEN 是这次评审实例（提交与这条运行第几次评审），原因只在同一次评审的卡上显示，
// 同一个提交换了 base 重评时不会带出旧提示。
import { RELEASE_REASON_MISSING, json, output, releaseReason } from './step.mjs';

const reason = releaseReason(json('ANSWER', {}));
output('route', reason ? 'released' : 'fix');
output('reason', reason);
output('token', process.env.TOKEN ?? '');
output('feedback', reason ? '' : RELEASE_REASON_MISSING);
