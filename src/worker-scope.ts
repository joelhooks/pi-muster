/** Worker wrappers use systemd-run --scope --unit=worker-<name>-<pid>.
 * Servo, 2026-10-26: children survived closed panes and retained gigabytes in orphan scopes.
 * Names alone are not ownership: another project or a replacement can reuse a row name.
 * pw-worker-scope stamps Description=muster:<project>/<row>:<sessionId> (Servo, pennywise 29c4445); require it exactly.
 * A member's launch binding can't prove ownership, because test runners start children with a cleaned environment
 * (Tin-Tin, #37), but a member bound to another row, or a live Pi, still keeps the scope.
 * gpg-agent and its helpers block reads of their environment, so a commit-signing test kept its scope (#553). Those
 * programs count as unbound; any other unreadable member still keeps the scope. */
export const WORKER_SCOPE_SCRIPT = `
import fs from 'node:fs';
import {join,basename} from 'node:path';
import {execFileSync} from 'node:child_process';
const request=JSON.parse(fs.readFileSync(0).toString('utf8'));
const {row,project}=request;
const {action}=request;
const run=(cmd,args)=>execFileSync(cmd,args,{encoding:'utf8',timeout:5000,stdio:['ignore','pipe','pipe']}).trim();
const description='muster:'+project+'/'+row.name+':'+row.sessionId;
const prefix='worker-'+row.name+'-';
const keyAgents=['gpg-agent','scdaemon','keyboxd','ssh-agent'];
const managers=row.machine==='local' ? [true] : [false,true];
const inspect=user=>{
  const systemctl=(...args)=>run('systemctl',user ? ['--user',...args] : args);
  let listing;
  try { listing=systemctl('list-units','--all','--type=scope','--output=json','--no-pager'); }
  catch (error) { if (user && row.machine!=='local') return null; throw error; }
  const units=JSON.parse(listing).map(entry=>entry.unit).filter(unit=>unit.startsWith(prefix) && /^[1-9][0-9]*\\.scope$/.test(unit.slice(prefix.length)));
  const show=unit=>Object.fromEntries(systemctl('show','--property=Slice,ActiveState,ControlGroup,Description',unit).split('\\n').map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)];}));
  // Tin-Tin, #37 review: an older scope of the same row name (an earlier session) is not ambiguity; the Description names
  // the session, so pick the one unit that names this row's session.
  const described=units.map(unit=>({unit,properties:show(unit)})).filter(entry=>entry.properties.Description===description);
  if (!units.length) return null;
  if (!described.length) return { unproven: 'scope kept: no Muster owner description matching this session' };
  if (described.length!==1) throw Error('ambiguous worker scopes');
  {
    const {unit,properties}=described[0];
    if (properties.Slice!=='fleet-workers.slice') throw Error('not in fleet-workers.slice');
    if (action==='restart' && properties.ActiveState!=='active') throw Error('worker scope is not active');
    const group=properties.ControlGroup;
    if (!group.startsWith('/') || group.split('/').includes('..') || basename(group)!==unit) throw Error('invalid scope cgroup');
    if (user && !group.endsWith('/user@'+process.getuid()+'.service/fleet.slice/fleet-workers.slice/'+unit)) throw Error('invalid user scope cgroup');
    const members=path=>[
      ...fs.readFileSync(join(path,'cgroup.procs'),'utf8').trim().split(/\\s+/).filter(Boolean),
      ...fs.readdirSync(path,{withFileTypes:true}).filter(entry=>entry.isDirectory()).flatMap(entry=>members(join(path,entry.name)))
    ];
    let matchedPi=0;
    for (const pid of new Set(members('/sys/fs/cgroup'+group))) {
      if (!/^[1-9][0-9]*$/.test(pid)) throw Error('invalid scope pid');
      try {
        const root='/proc/'+pid;
        const comm=fs.readFileSync(join(root,'comm'),'utf8').trim();
        const argv=fs.readFileSync(join(root,'cmdline'),'utf8').split('\\0').filter(Boolean);
        const pi=comm==='pi' || argv.slice(0,2).some(arg=>basename(arg)==='pi' || arg.includes('/pi-coding-agent/') || arg.includes('/pi/dist/'));
        if (pi && action==='close') throw Error('live Pi in scope');
        let environ='';
        try { environ=fs.readFileSync(join(root,'environ'),'utf8'); }
        catch (error) { if (error.code!=='EACCES' || pi || !keyAgents.includes(comm)) throw error; }
        const env=Object.fromEntries(environ.split('\\0').filter(Boolean).map(entry=>{const i=entry.indexOf('=');return [entry.slice(0,i),entry.slice(i+1)];}));
        const binding=env.MUSTER_REMOTE_ROW ? JSON.parse(env.MUSTER_REMOTE_ROW) : null;
        if (binding && (binding.name!==row.name || binding.sessionId!==row.sessionId || binding.cwd!==row.cwd || binding.machine!==row.machine || env.MUSTER_PROJECT_SLUG!==project)) throw Error('different row in scope');
        if (pi && action==='restart') {
          // The launcher binding and Herdr's pane identity must agree; a scope Description alone proves no pane.
          const hasArg=(flag,value)=>argv.includes(flag) && argv[argv.indexOf(flag)+1]===value;
          // Pi sets process.title, which replaces Linux cmdline with just "pi". If argv is still visible, require it to agree too.
          const titled=comm==='pi' && argv.length===1 && argv[0]==='pi';
          if (!binding || env.HERDR_PANE_ID!==row.pane.paneId || binding.pane?.terminalId!==row.pane.terminalId || binding.pane.paneId!==row.pane.paneId ||
              (!titled && !hasArg('--session-id',row.sessionId) && !hasArg('--session',row.sessionFile))) throw Error('unproven Pi in scope');
          matchedPi++;
        }
      } catch (error) {
        // A process may exit during inspection. Any other unreadable member is unsafe to kill.
        if ((error.code!=='ENOENT' && error.code!=='ESRCH') || fs.existsSync('/proc/'+pid)) throw error;
      }
    }
    return {unit,user,matchedPi};
  }
};
const note=text=>process.stdout.write(text);
const scopes=()=>{
  const found=[];
  let unproven;
  for (const user of managers) {
    const match=inspect(user);
    if (match?.unproven) unproven=match.unproven;
    else if (match) found.push(match);
  }
  return {found,unproven};
};
// KITT, 2026-12-23: the pane closes just before this runs, so a Pi that is still exiting read as live and its scope was
// reported left running. Give it a moment; one that stays keeps its scope as before.
const exitWaitMs=5000;
const settled=()=>{
  const deadline=Date.now()+exitWaitMs;
  for (let waited=false;;waited=true) {
    try { return {...scopes(),waited}; }
    catch (error) {
      if (action!=='close' || error.message!=='live Pi in scope' || Date.now()>=deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,250);
    }
  }
};
try {
  const {found,unproven,waited}=settled();
  if (found.length>1) throw Error('ambiguous worker scopes');
  if (action==='restart') {
    if (found[0]?.matchedPi===1) note('proven');
  }
  else if (action!=='close') throw Error('unknown scope action');
  else if (!found.length) note(unproven ?? (waited ? 'scope ended with its Pi: '+row.name : 'scope cleanup: no matching worker scope for '+row.name));
  else {
    const {unit,user}=found[0];
    if (user) run('systemctl',['--user','stop',unit]);
    else run('sudo',['-n','systemctl','stop',unit]);
    note('scope stopped: '+unit);
  }
} catch (error) {
  if (action==='restart') process.exitCode=1;
  else if (['not in fleet-workers.slice','ambiguous worker scopes','invalid user scope cgroup'].includes(error.message)) note('scope kept: '+error.message);
  else note('scope cleanup incomplete for '+row.name+': '+(error.message.includes('live Pi') ? 'live Pi in scope; left running' : error.message.includes('different row') ? 'different row in scope; left running' : 'inspection or stop failed; inspect the row scope before stopping it manually'));
}
`;
