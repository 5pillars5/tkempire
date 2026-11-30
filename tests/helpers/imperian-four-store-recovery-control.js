'use strict';
const {execFileSync}=require('node:child_process');
const sides=['membership','journal','custody','anchor'];
const names={membership:'imperian_four_store_recovery_membership_test',journal:'imperian_four_store_recovery_journal_test',custody:'imperian_four_store_recovery_custody_test',anchor:'imperian_four_store_recovery_anchor_test'};
const schemas={membership:'imperian_membership',journal:'imperian_journal',custody:'imperian_checkpoint',anchor:'imperian_consumer_anchor'};
const ports={membership:'5432',journal:'5433',custody:'5434',anchor:'5435'};
const admin=side=>`postgres://postgres:four-store-recovery-ci-only-admin@127.0.0.1:${ports[side]}/${names[side]}`;
const runtime=(side,role)=>`postgres://${role}:four-store-recovery-ci-only-runtime@127.0.0.1:${ports[side]}/${names[side]}`;
function requireContext(env=process.env,platform=process.platform){
 if(env.CI!=='true'||env.GITHUB_ACTIONS!=='true'||env.RUNNER_ENVIRONMENT!=='github-hosted'||env.RUNNER_OS!=='Linux'||platform!=='linux'||
  env.IMPERIAN_FOUR_STORE_RECOVERY_CI_CONTROL!=='1'||!/^\d+$/.test(env.GITHUB_RUN_ID||'')||!/^\d+$/.test(env.GITHUB_RUN_ATTEMPT||''))
  throw Error('REFUSE_NON_DISPOSABLE_FOUR_STORE_RECOVERY');
 for(const key of ['DATABASE_URL','IMPERIAN_AUTH_DATABASE_URL','IMPERIAN_MEMBERSHIP_DATABASE_URL','IMPERIAN_JOURNAL_DATABASE_URL',
  'IMPERIAN_CHECKPOINT_DATABASE_URL','IMPERIAN_CONSUMER_ANCHOR_DATABASE_URL','IMPERIAN_CHECKPOINT_RECOVERY_JOURNAL_URL','IMPERIAN_CHECKPOINT_RECOVERY_CUSTODY_URL','IMPERIAN_CHECKPOINT_RECOVERY_ANCHOR_URL','IMPERIAN_AUTH_TEST_DATABASE_URL','IMPERIAN_MEMBERSHIP_TEST_DATABASE_URL',
  'IMPERIAN_JOURNAL_TEST_DATABASE_URL','IMPERIAN_CHECKPOINT_TEST_DATABASE_URL','IMPERIAN_OUTBOX_MEMBERSHIP_TEST_DATABASE_URL','IMPERIAN_OUTBOX_JOURNAL_TEST_DATABASE_URL'])
  if(env[key])throw Error('REFUSE_EXTERNAL_FOUR_STORE_RECOVERY_CONFIGURATION');
 const ids={};for(const side of sides){const upper=side.toUpperCase();
  if(env['IMPERIAN_FOUR_STORE_RECOVERY_'+upper+'_URL']!==admin(side))throw Error('REFUSE_FOUR_STORE_RECOVERY_URL');
  ids[side]=env['IMPERIAN_FOUR_STORE_RECOVERY_'+upper+'_CONTAINER_ID'];
  if(!/^[0-9a-f]{64}$/.test(ids[side]||''))throw Error('REFUSE_FOUR_STORE_RECOVERY_CONTAINER');
 }
 if(new Set(Object.values(ids)).size!==4)throw Error('REFUSE_SHARED_FOUR_STORE_RECOVERY_CONTAINER');
 return Object.freeze({ids:Object.freeze(ids),run:env.GITHUB_RUN_ID+'-'+env.GITHUB_RUN_ATTEMPT});
}
class FourStoreRecoveryControl {
 constructor(context,run=args=>execFileSync('docker',args,{encoding:'utf8',timeout:45000,stdio:['ignore','pipe','pipe']})){
  this.context=context;this.run=run;this.verified=false;}
 verify(){for(const side of sides){const rows=JSON.parse(this.run(['inspect',this.context.ids[side]])),d=rows[0],labels=d?.Config?.Labels;
  if(rows.length!==1||d.Id!==this.context.ids[side]||d.Config.Image!=='postgres:16'||labels?.['imperian.four-store-recovery']!=='disposable'||
   labels?.['imperian.four-store-side']!==side||labels?.['imperian.four-store-run']!==this.context.run||
   !['POSTGRES_DB='+names[side],'POSTGRES_USER=postgres','POSTGRES_PASSWORD=four-store-recovery-ci-only-admin'].every(x=>d.Config.Env.includes(x))||
   !d.NetworkSettings?.Ports?.['5432/tcp']?.some(p=>p.HostPort===ports[side]&&['127.0.0.1','0.0.0.0','::'].includes(p.HostIp)))
   throw Error('REFUSE_UNVERIFIED_FOUR_STORE_RECOVERY_CONTAINER');
 }this.verified=true;}
 target(side){if(!this.verified||!sides.includes(side))throw Error('FOUR_STORE_RECOVERY_TARGET_NOT_VERIFIED');return this.context.ids[side];}
 file(side,slot){this.target(side);if(!['old','current'].includes(slot)&&!(side==='membership'&&slot==='pending'))throw Error('FOUR_STORE_RECOVERY_BACKUP_SLOT');
  return '/tmp/imperian-four-store-recovery-'+this.context.run+'-'+side+'-'+slot+'.dump';}
 exec(side,args){return this.run(['exec','--user','postgres',this.target(side),...args]);}
 dump(side,slot){this.exec(side,['pg_dump','--username=postgres','--dbname='+names[side],'--format=custom','--schema='+schemas[side],'--file='+this.file(side,slot)]);}
 restore(side,slot){this.exec(side,['pg_restore','--username=postgres','--dbname='+names[side],'--single-transaction','--exit-on-error','--no-owner','--no-privileges',this.file(side,slot)]);}
 stop(side){this.run(['stop','--time','10',this.target(side)]);}
 start(side){this.run(['start',this.target(side)]);}
 ready(side){try{this.exec(side,['pg_isready','--username=postgres','--dbname='+names[side]]);return true;}catch{return false;}}
 cleanup(){for(const side of sides)for(const slot of (side==='membership'?['old','current','pending']:['old','current']))this.exec(side,['rm','-f','--',this.file(side,slot)]);}
}
module.exports={sides,names,schemas,ports,admin,runtime,requireContext,FourStoreRecoveryControl};
