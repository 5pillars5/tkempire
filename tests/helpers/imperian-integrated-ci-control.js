'use strict';
const path=require('node:path'),{execFileSync}=require('node:child_process');
const names={membership:'imperian_outbox_membership_test',journal:'imperian_outbox_journal_test'};
const ports={membership:'5432',journal:'5433'};
const admin=side=>`postgres://postgres:outbox-ci-only-admin@127.0.0.1:${ports[side]}/${names[side]}`;
const runtime=(side,role)=>`postgres://${role}:outbox-ci-only-runtime@127.0.0.1:${ports[side]}/${names[side]}`;
function requireContext(env=process.env,platform=process.platform){
 if(env.CI!=='true'||env.GITHUB_ACTIONS!=='true'||env.RUNNER_ENVIRONMENT!=='github-hosted'||env.RUNNER_OS!=='Linux'||platform!=='linux'||
  env.IMPERIAN_INTEGRATED_CI_CONTROL!=='1'||!/^\d+$/.test(env.GITHUB_RUN_ID||'')||!/^\d+$/.test(env.GITHUB_RUN_ATTEMPT||'')||
  env.RUNNER_TEMP!=='/home/runner/work/_temp'||env.IMPERIAN_OUTBOX_MEMBERSHIP_TEST_DATABASE_URL!==admin('membership')||
  env.IMPERIAN_OUTBOX_JOURNAL_TEST_DATABASE_URL!==admin('journal')||env.DATABASE_URL||env.IMPERIAN_AUTH_DATABASE_URL||
  env.IMPERIAN_MEMBERSHIP_DATABASE_URL||env.IMPERIAN_JOURNAL_DATABASE_URL)throw Error('REFUSE_NON_DISPOSABLE_INTEGRATED_CI_TARGET');
 const ids={membership:env.IMPERIAN_INTEGRATED_MEMBERSHIP_CONTAINER_ID,journal:env.IMPERIAN_INTEGRATED_JOURNAL_CONTAINER_ID};
 if(Object.values(ids).some(x=>!/^[0-9a-f]{64}$/.test(x||''))||ids.membership===ids.journal)throw Error('REFUSE_INTEGRATED_CONTAINER_IDS');
 return Object.freeze({ids:Object.freeze(ids),run:env.GITHUB_RUN_ID+'-'+env.GITHUB_RUN_ATTEMPT,
  exportPath:path.posix.join(env.RUNNER_TEMP,'imperian-integrated-'+env.GITHUB_RUN_ID+'-'+env.GITHUB_RUN_ATTEMPT+'.json')});
}
class IntegratedCiControl {
 constructor(c,run=args=>execFileSync('docker',args,{encoding:'utf8',timeout:45000,stdio:['ignore','pipe','pipe']})){this.c=c;this.run=run;this.verified=false;}
 verify(){for(const side of ['membership','journal']){
  const list=JSON.parse(this.run(['inspect',this.c.ids[side]])),d=list[0],labels=d?.Config?.Labels,p=d?.NetworkSettings?.Ports?.['5432/tcp'];
  if(list.length!==1||d.Id!==this.c.ids[side]||d.Config.Image!=='postgres:16'||labels?.['imperian.integrated-ci']!=='disposable'||
   labels?.['imperian.integrated-side']!==side||labels?.['imperian.integrated-run']!==this.c.run||
   !['POSTGRES_DB='+names[side],'POSTGRES_USER=postgres','POSTGRES_PASSWORD=outbox-ci-only-admin'].every(v=>d.Config.Env.includes(v))||
   !p?.some(v=>v.HostPort===ports[side]&&['0.0.0.0','127.0.0.1','::'].includes(v.HostIp)))throw Error('REFUSE_UNVERIFIED_INTEGRATED_CONTAINER');
 }this.verified=true;}
 target(side){if(!this.verified||!Object.hasOwn(names,side))throw Error('INTEGRATED_CONTAINER_NOT_VERIFIED');return this.c.ids[side];}
 file(side,slot){this.target(side);if(!['old','pending'].includes(slot))throw Error('INTEGRATED_BACKUP_SLOT');return '/tmp/imperian-integrated-'+this.c.run+'-'+side+'-'+slot+'.dump';}
 exec(side,args){return this.run(['exec','--user','postgres',this.target(side),...args]);}
 dump(side,slot='old'){this.exec(side,['pg_dump','--username=postgres','--dbname='+names[side],'--format=custom',
  '--schema='+ (side==='membership'?'imperian_membership':'imperian_journal'),'--file='+this.file(side,slot)]);}
 restore(side,slot='old'){this.exec(side,['pg_restore','--username=postgres','--dbname='+names[side],
  '--single-transaction','--exit-on-error','--no-owner','--no-privileges',this.file(side,slot)]);}
 stop(side){this.run(['stop','--time','10',this.target(side)]);}
 start(side){this.run(['start',this.target(side)]);}
 ready(side){try{this.exec(side,['pg_isready','--username=postgres','--dbname='+names[side]]);return true;}catch{return false;}}
 cleanup(){for(const side of ['membership','journal'])for(const slot of ['old','pending'])
  this.exec(side,['rm','-f','--',this.file(side,slot)]);}
}
module.exports={admin,runtime,names,requireContext,IntegratedCiControl};
