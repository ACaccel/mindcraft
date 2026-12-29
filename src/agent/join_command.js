/**
 * What the bot says right after joining, for a server with an auth plugin: its own password's login when
 * MC_PASSWORD_<name> is set, else MC_JOIN_COMMAND.
 * @returns {string|undefined} nothing when the server needs nothing said.
 */
export function joinCommand(name, env) {
    const password = env[`MC_PASSWORD_${name}`];
    return password ? `/login ${password}` : env.MC_JOIN_COMMAND;
}
