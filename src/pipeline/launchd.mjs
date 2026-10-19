import { join } from 'node:path';
const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
export const launchdLabel = 'jp.article-evaluator.pipeline';
export const notificationLaunchdLabel = 'jp.article-evaluator.notifications';
export const pipelineStartHours = [23, 0, 1, 2, 3, 4, 5, 6];
export function nextStart23(now = new Date()) {
  const local = new Date(now.getTime() + 9 * 3600_000);
  const next = Date.parse(`${local.toISOString().slice(0, 10)}T23:00:00+09:00`);
  return new Date(next > now.getTime() ? next : next + 24 * 3600_000).toISOString();
}
export function buildLaunchAgent({ cwd, node, path, hours = null }) {
  if (!cwd?.startsWith('/') || !node?.startsWith('/') || !path) throw new Error('INVALID_LAUNCHD_PATH');
  if (hours !== null && (!Array.isArray(hours) || !hours.length || hours.some(hour => !Number.isInteger(hour) || hour < 0 || hour > 23)
    || new Set(hours).size !== hours.length)) throw new Error('INVALID_LAUNCHD_HOURS');
  const string = text => `<string>${escape(text)}</string>`;
  const interval = hours === null ? '<dict><key>Minute</key><integer>0</integer></dict>'
    : `<array>${hours.map(hour => `<dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>0</integer></dict>`).join('')}</array>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${string(launchdLabel)}
<key>ProgramArguments</key><array>${string(node)}${string(join(cwd, 'scripts/pipeline-run.mjs'))}</array>
<key>WorkingDirectory</key>${string(cwd)}
<key>EnvironmentVariables</key><dict><key>PATH</key>${string(path)}</dict>
<key>StartCalendarInterval</key>${interval}
<key>RunAtLoad</key><false/><key>KeepAlive</key><false/>
<key>ThrottleInterval</key><integer>60</integer>
<key>StandardOutPath</key>${string(join(cwd, '.codex-runtime/pipeline/launchd.stdout.log'))}
<key>StandardErrorPath</key>${string(join(cwd, '.codex-runtime/pipeline/launchd.stderr.log'))}
</dict></plist>\n`;
}

export function buildNotificationLaunchAgent({ cwd, node, path }) {
  if (!cwd?.startsWith('/') || !node?.startsWith('/') || !path) throw new Error('INVALID_LAUNCHD_PATH');
  const string = text => `<string>${escape(text)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${string(notificationLaunchdLabel)}
<key>ProgramArguments</key><array>${string(node)}${string(join(cwd, 'scripts/dispatch-pipeline-notifications.mjs'))}</array>
<key>WorkingDirectory</key>${string(cwd)}
<key>EnvironmentVariables</key><dict><key>PATH</key>${string(path)}</dict>
<key>StartCalendarInterval</key><dict><key>Hour</key><integer>6</integer><key>Minute</key><integer>10</integer></dict>
<key>RunAtLoad</key><false/><key>KeepAlive</key><false/>
<key>ThrottleInterval</key><integer>60</integer>
<key>StandardOutPath</key>${string(join(cwd, '.codex-runtime/pipeline/notification-launchd.stdout.log'))}
<key>StandardErrorPath</key>${string(join(cwd, '.codex-runtime/pipeline/notification-launchd.stderr.log'))}
</dict></plist>\n`;
}

// A repeat install of the identical job preserves its original start gate.
// A different registered definition requires an explicit update, without
// overwriting the plist of an already-running worker.
export async function registerLaunchAgent({artifact,destination,uid,runner,read,copy,label=launchdLabel}) {
 const active=await runner({executable:'/bin/launchctl',args:['print',`gui/${uid}/${label}`],timeoutMs:10_000});
 if(active.code===0){
  let existing;try{existing=await read(destination,'utf8')}catch{throw new Error('LAUNCHD_REGISTERED_DEFINITION_UNCONFIRMED')}
  if(existing!==await read(artifact,'utf8'))throw new Error('LAUNCHD_ALREADY_REGISTERED_DIFFERENT');
  return {alreadyRegistered:true};
 }
 await copy(artifact,destination);
 const result=await runner({executable:'/bin/launchctl',args:['bootstrap',`gui/${uid}`,destination],timeoutMs:15_000});
 if(result.code!==0)throw new Error('LAUNCHD_BOOTSTRAP_FAILED');
 return {alreadyRegistered:false};
}
