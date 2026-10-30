import { join } from 'node:path';
const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
export const launchdLabel = 'jp.article-evaluator.pipeline';
export const notificationLaunchdLabel = 'jp.article-evaluator.notifications';
export const notificationRetryLaunchdLabel = 'jp.article-evaluator.notification-retries';
export function nextHourlyStart(now = new Date()) {
  return new Date((Math.floor(now.getTime() / 3_600_000) + 1) * 3_600_000).toISOString();
}
export function buildLaunchAgent({ cwd, node, path }) {
  if (!cwd?.startsWith('/') || !node?.startsWith('/') || !path) throw new Error('INVALID_LAUNCHD_PATH');
  const string = text => `<string>${escape(text)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${string(launchdLabel)}
<key>ProgramArguments</key><array>${string(node)}${string(join(cwd, 'scripts/pipeline-run.mjs'))}</array>
<key>WorkingDirectory</key>${string(cwd)}
<key>EnvironmentVariables</key><dict><key>PATH</key>${string(path)}</dict>
<key>StartCalendarInterval</key><dict><key>Minute</key><integer>0</integer></dict>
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

export function buildNotificationRetryLaunchAgent({ cwd, node, path }) {
  if (!cwd?.startsWith('/') || !node?.startsWith('/') || !path) throw new Error('INVALID_LAUNCHD_PATH');
  const string = text => `<string>${escape(text)}</string>`;
  const retryTimes = [7, 8, 9].map(hour => `<dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>10</integer></dict>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${string(notificationRetryLaunchdLabel)}
<key>ProgramArguments</key><array>${string(node)}${string(join(cwd, 'scripts/dispatch-pipeline-notifications.mjs'))}</array>
<key>WorkingDirectory</key>${string(cwd)}
<key>EnvironmentVariables</key><dict><key>PATH</key>${string(path)}</dict>
<key>StartCalendarInterval</key><array>${retryTimes}</array>
<key>RunAtLoad</key><false/><key>KeepAlive</key><false/>
<key>ThrottleInterval</key><integer>60</integer>
<key>StandardOutPath</key>${string(join(cwd, '.codex-runtime/pipeline/notification-retry-launchd.stdout.log'))}
<key>StandardErrorPath</key>${string(join(cwd, '.codex-runtime/pipeline/notification-retry-launchd.stderr.log'))}
</dict></plist>\n`;
}

// A repeat install of the identical job preserves its start gate. Replacing a
// registered plist is explicit in the installer and verifies both bootout and
// bootstrap results before reporting the new definition as active.
export async function registerLaunchAgent({artifact,destination,uid,runner,read,copy,write,label=launchdLabel}) {
 const domain=`gui/${uid}`, target=`${domain}/${label}`;
 const print=()=>runner({executable:'/bin/launchctl',args:['print',target],timeoutMs:10_000});
 const missing=output=>output.code===113||/Could not find service|No such process/i.test(`${output.stdout??''}\n${output.stderr??''}`);
 const active=await print();
 if(active.code!==0&&!missing(active))throw new Error('LAUNCHD_STATUS_UNAVAILABLE');
 let previous,updated=false;
 if(active.code===0){
  try{previous=await read(destination,'utf8')}catch{throw new Error('LAUNCHD_REGISTERED_DEFINITION_UNCONFIRMED')}
  if(previous===await read(artifact,'utf8'))return {alreadyRegistered:true};
  const stopped=await runner({executable:'/bin/launchctl',args:['bootout',target],timeoutMs:15_000});
  if(stopped.code!==0)throw new Error('LAUNCHD_BOOTOUT_FAILED');
  const afterStop=await print();
  if(afterStop.code===0)throw new Error('LAUNCHD_BOOTOUT_UNCONFIRMED');
  if(!missing(afterStop))throw new Error('LAUNCHD_STATUS_UNAVAILABLE');
  updated=true;
 }
 await copy(artifact,destination);
 const restore=async()=>{
  if(!updated||previous===undefined||typeof write!=='function')return;
  await write(destination,previous);
  const rollback=await runner({executable:'/bin/launchctl',args:['bootstrap',domain,destination],timeoutMs:15_000});
  if(rollback.code!==0)throw new Error('LAUNCHD_ROLLBACK_FAILED');
 };
 const result=await runner({executable:'/bin/launchctl',args:['bootstrap',domain,destination],timeoutMs:15_000});
 if(result.code!==0){await restore();throw new Error('LAUNCHD_BOOTSTRAP_FAILED');}
 const verified=await print();
 if(verified.code!==0){
  await runner({executable:'/bin/launchctl',args:['bootout',target],timeoutMs:15_000});
  await restore();
  throw new Error('LAUNCHD_REGISTER_VERIFY_FAILED');
 }
 return {alreadyRegistered:false,updated};
}
