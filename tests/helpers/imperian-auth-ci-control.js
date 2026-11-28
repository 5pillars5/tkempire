'use strict';
const {execFileSync}=require('node:child_process');
const ADMIN='postgres://postgres:imperian-ci-only@127.0.0.1:5432/imperian_auth_test';
const RUNTIME='postgres://imperian_auth_runtime:imperian-ci-only-runtime@127.0.0.1:5432/imperian_auth_test';
function requireContext(env=process.env,platform=process.platform){
 if(env.CI!=='true'||env.GITHUB_ACTIONS!=='true'||env.RUNNER_ENVIRONMENT!=='github-hosted'||
  env.RUNNER_OS!=='Linux'||platform!=='linux'||env.IMPERIAN_AUTH_CI_CONTROL!=='1'||
  !/^[0-9a-f]{64}$/.test(env.IMPERIAN_AUTH_CI_CONTAINER_ID||'')||
  !/^\d+$/.test(env.GITHUB_RUN_ID||'')||!/^\d+$/.test(env.GITHUB_RUN_ATTEMPT||'')||
  env.IMPERIAN_AUTH_CI_ADMIN_URL!==ADMIN||env.IMPERIAN_AUTH_CI_RUNTIME_URL!==RUNTIME||
  env.IMPERIAN_AUTH_DATABASE_URL)throw Error('REFUSE_NON_DISPOSABLE_CI_TARGET');
 return {id:env.IMPERIAN_AUTH_CI_CONTAINER_ID,run:env.GITHUB_RUN_ID+'-'+env.GITHUB_RUN_ATTEMPT,
  dump:'/tmp/imperian-auth-ci-'+env.GITHUB_RUN_ID+'-'+env.GITHUB_RUN_ATTEMPT+'.dump',admin:ADMIN,runtime:RUNTIME};
}
function verifyContainer(c,details){
 const d=details[0],labels=d?.Config?.Labels,ports=d?.NetworkSettings?.Ports?.['5432/tcp'];
 if(details.length!==1||d.Id!==c.id||d.Config.Image!=='postgres:16'||
  labels?.['imperian.auth-ci']!=='disposable'||labels?.['imperian.auth-ci-run']!==c.run||
  !d.Config.Env.includes('POSTGRES_DB=imperian_auth_test')||
  !ports?.some(p=>p.HostPort==='5432'&&['0.0.0.0','127.0.0.1','::'].includes(p.HostIp)))
  throw Error('REFUSE_UNVERIFIED_CI_CONTAINER');
 return d;
}
class CiPostgresControl {
 constructor(c,run=(args)=>execFileSync('docker',args,{encoding:'utf8',timeout:45000,stdio:['ignore','pipe','pipe']})){
  this.c=c;this.run=run;this.verified=false;
 }
 verify(){verifyContainer(this.c,JSON.parse(this.run(['inspect',this.c.id])));this.verified=true;}
 command(args){if(!this.verified)throw Error('CI_CONTAINER_NOT_VERIFIED');return this.run(args);}
 exec(args){return this.command(['exec','--user','postgres',this.c.id,...args]);}
 dump(){this.exec(['pg_dump','--username=postgres','--dbname=imperian_auth_test','--format=custom',
  '--schema=imperian_auth','--file='+this.c.dump]);}
 stop(){this.command(['stop','--time','10',this.c.id]);}
 start(){this.command(['start',this.c.id]);}
 ready(){try{this.exec(['pg_isready','--username=postgres','--dbname=imperian_auth_test']);return true;}catch{return false;}}
 restore(){this.exec(['pg_restore','--username=postgres','--dbname=imperian_auth_test',
  '--single-transaction','--exit-on-error','--no-owner','--no-privileges',this.c.dump]);}
 cleanup(){this.exec(['rm','-f','--',this.c.dump]);}
}
module.exports={ADMIN,RUNTIME,requireContext,verifyContainer,CiPostgresControl};
