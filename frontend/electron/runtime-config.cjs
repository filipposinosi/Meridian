const path = require('node:path');

function runtimeConfig({ isPackaged, env, home, appData, platform }) {
  const isDev = !isPackaged && env.MERIDIAN_DEV === '1';
  let stateDir;
  if (env.MERIDIAN_STATE_ROOT) {
    stateDir = env.MERIDIAN_STATE_ROOT.startsWith('~/')
      ? path.join(home, env.MERIDIAN_STATE_ROOT.slice(2))
      : env.MERIDIAN_STATE_ROOT;
    if (!path.isAbsolute(stateDir)) throw new Error('MERIDIAN_STATE_ROOT must be an absolute path');
  } else if (platform === 'darwin') {
    stateDir = path.join(appData, isDev ? 'Meridian-dev' : 'Meridian');
  } else {
    const base = path.isAbsolute(env.XDG_DATA_HOME || '') ? env.XDG_DATA_HOME : path.join(home, '.local', 'share');
    stateDir = path.join(base, isDev ? 'meridian-dev' : 'meridian');
  }
  return { isDev, stateDir };
}

module.exports = { runtimeConfig };
