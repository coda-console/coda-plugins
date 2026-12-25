// What the host of the Feishu logins, the machines that lease from it and the local socket say to one another: the protocol's
// name, the limits of a request, and a failure whose words are this plugin's own (`said`), which may cross an edge as
// `{ error: { code, message } }`. No token or secret is ever in one.
export const KIND = 'feishu/account@1', PLUGIN = 'feishu';
// The most a request of the `lease` stream may say, and the most a line of the local socket may be.
export const MAX_BODY = 16 * 1024, MAX_LINE = 64 * 1024;
// Whom a lease is asked for: the account's default identity, its signed-in user, or its app (the bot). A request that says none
// is of a version of this plugin that knows only users.
export const IDENTITIES = ['default', 'user', 'bot'];
// `status`: the HTTP status the stream answers it with.
export const said = (message, code, status = 400) => Object.assign(new Error(message), { safe: true, code, status });
export const toJSON = error => ({ code: error.code, message: error.message });
