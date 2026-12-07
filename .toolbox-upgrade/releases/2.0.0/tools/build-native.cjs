'use strict';
// Developer build only. Uses an already installed Windows SDK/MSVC; never downloads tools.
const fs=require('fs'),path=require('path'),cp=require('child_process'),crypto=require('crypto');
const root=path.resolve(__dirname,'..'),sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const ownedRecoveryHelper='// OWNED RECOVERY NOT EXECUTED\n',ownedRecoveryLock='OWNED DLL NOT LOADED';
const ownedProductionBootstrap='// owned production bootstrap fixture\n',ownedRuntimeBootstrap='// owned runtime bootstrap fixture\n';
function buildNative({output,target='launcher',version='2.0.0',tests=false,headers}={}){
 if(process.platform!=='win32'||process.arch!=='x64')throw Error('Native builds require Windows x64.');
 if(!output||!['launcher','lock'].includes(target)||!/^\d+\.\d+\.\d+$/.test(version))throw Error('Specify an output directory and valid native build target/version.');
 const out=path.resolve(output);fs.mkdirSync(out,{recursive:true});
 const vswhere=path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','Microsoft Visual Studio/Installer/vswhere.exe');
 if(!fs.existsSync(vswhere))throw Error('Existing Visual Studio Build Tools locator is required.');
 const vs=cp.execFileSync(vswhere,['-latest','-products','*','-requires','Microsoft.VisualStudio.Component.VC.Tools.x86.x64','-property','installationPath'],{encoding:'utf8',windowsHide:true}).trim();
 if(!vs||!fs.existsSync(path.join(vs,'VC/Auxiliary/Build/vcvars64.bat')))throw Error('Existing MSVC x64 Build Tools are required.');
 const command=['@echo off','setlocal','call "%TB_VS%\\VC\\Auxiliary\\Build\\vcvars64.bat"','if errorlevel 1 exit /b 1'];
 if(target==='launcher'){
  if(tests){command.push('cl /nologo /W4 /WX /EHsc /std:c++17 /MT /guard:cf /Fe:"%TB_OUT%\\owned-runtime.exe" "%TB_ROOT%\\tools\\native\\owned-runtime.cpp" /link /DYNAMICBASE /NXCOMPAT /HIGHENTROPYVA /GUARD:CF','if errorlevel 1 exit /b 1');}
  const spec=JSON.parse(fs.readFileSync(path.join(root,'runtime.json'))),inventory=JSON.parse(fs.readFileSync(path.join(root,spec.filesManifest))).files;
  if(!spec.legacyBootstrap||!/^[a-f0-9]{64}$/.test(spec.legacyBootstrap.sha256))throw Error('Pinned legacy bootstrap executable metadata is required.');
  // Test binary is built first, then a second deterministic header-rendering pass follows.
  const render=()=>{
   let text='#pragma once\nstruct RuntimeFile { const wchar_t* name; const char* sha; unsigned long long bytes; };\n';
   if(tests){const fake=fs.readFileSync(path.join(out,'owned-runtime.exe'));text+='#ifdef LAUNCHER_TEST\nstatic const RuntimeFile RuntimeFiles[] = {{ L"electron.exe", "'+sha(fake)+'", '+fake.length+'ULL }};\nstatic const char* LegacyExeSha="'+sha(fake)+'";\nstatic const unsigned long long LegacyExeBytes='+fake.length+'ULL;\nstatic const char* ProductionBootstrapSha="'+sha(Buffer.from(ownedProductionBootstrap))+'";\nstatic const char* RuntimeBootstrapSha="'+sha(Buffer.from(ownedRuntimeBootstrap))+'";\n#else\n';}
   text+='static const RuntimeFile RuntimeFiles[] = {\n'+Object.entries(inventory).map(([name,value])=>' {L'+JSON.stringify(name)+',"'+value.sha256+'",'+value.bytes+'ULL}').join(',\n')+'\n};\nstatic const char* LegacyExeSha="'+spec.legacyBootstrap.sha256+'";\nstatic const unsigned long long LegacyExeBytes='+spec.legacyBootstrap.bytes+'ULL;\nstatic const char* ProductionBootstrapSha="'+sha(fs.readFileSync(path.join(root,'bin/production-bootstrap.cjs')))+'";\nstatic const char* RuntimeBootstrapSha="'+sha(fs.readFileSync(path.join(root,'bin/runtime-bootstrap.cjs')))+'";\n';
   if(tests)text+='#endif\n';
   const recoveryPins=(helper,lock)=>'static const char* RecoveryHelperSha="'+sha(helper)+'";\nstatic const char* RecoveryLockSha="'+sha(lock)+'";\n';
   if(tests)text+='#ifdef LAUNCHER_TEST\n'+recoveryPins(Buffer.from(ownedRecoveryHelper),Buffer.from(ownedRecoveryLock))+'#else\n';
   text+=recoveryPins(fs.readFileSync(path.join(root,'bin/update-transaction.cjs')),fs.readFileSync(path.join(root,'bin/runtime-lock.node')));
   if(tests)text+='#endif\n';
   fs.writeFileSync(path.join(out,'runtime-inventory.h'),text);
  };
  if(tests){run(command.concat(['exit /b 0']),'build-owned.cmd');command.length=4;}
  render();
  const icon=path.join(root,'bin/gui/assets/icon.ico').replace(/\\/g,'\\\\'),v=version.replace(/\./g,',')+',0';
  fs.writeFileSync(path.join(out,'launcher.rc'),'#pragma code_page(65001)\n#include <windows.h>\n1 ICON "'+icon+'"\n1 VERSIONINFO\n FILEVERSION '+v+'\n PRODUCTVERSION '+v+'\n FILETYPE VFT_APP\n BEGIN\n BLOCK "StringFileInfo"\n BEGIN\n BLOCK "040904b0"\n BEGIN\n VALUE "FileDescription", "toolbox-upgrade\\0"\n VALUE "ProductName", "toolbox-upgrade\\0"\n VALUE "FileVersion", "'+version+'.0\\0"\n VALUE "OriginalFilename", "TeraToolbox.exe\\0"\n END\n END\n BLOCK "VarFileInfo"\n BEGIN\n VALUE "Translation", 0x409, 1200\n END\n END\n');
  command.push('rc /nologo /fo "%TB_OUT%\\launcher.res" "%TB_OUT%\\launcher.rc"','if errorlevel 1 exit /b 1','cl /Bv /nologo /W4 /WX /EHsc /std:c++17 /MT /guard:cf /DUNICODE /D_UNICODE /I"%TB_OUT%" /Fe:"%TB_OUT%\\TeraToolbox.exe" "%TB_ROOT%\\tools\\native\\launcher.cpp" "%TB_OUT%\\launcher.res" /link /SUBSYSTEM:WINDOWS /DYNAMICBASE /NXCOMPAT /HIGHENTROPYVA /GUARD:CF /MANIFEST:EMBED /MANIFESTUAC:"level=\'requireAdministrator\' uiAccess=\'false\'"','if errorlevel 1 exit /b 1');
  if(tests)command.push('cl /nologo /W4 /WX /EHsc /std:c++17 /MT /guard:cf /DUNICODE /D_UNICODE /DLAUNCHER_TEST /I"%TB_OUT%" /Fe:"%TB_OUT%\\owned-launcher.exe" "%TB_ROOT%\\tools\\native\\launcher.cpp" /link /SUBSYSTEM:CONSOLE /DYNAMICBASE /NXCOMPAT /HIGHENTROPYVA /GUARD:CF /MANIFEST:EMBED /MANIFESTUAC:"level=\'asInvoker\' uiAccess=\'false\'"','if errorlevel 1 exit /b 1');
  command.push('mt /nologo -inputresource:"%TB_OUT%\\TeraToolbox.exe";#1 -out:"%TB_OUT%\\launcher.manifest"','if errorlevel 1 exit /b 1');
 }else{
  if(!headers||!fs.existsSync(path.join(headers,'include/node/node_api.h'))||!fs.existsSync(path.join(headers,'x64/node.lib')))throw Error('Explicit existing Electron 45.6.1 headers/node.lib are required.');
  command.push('cl /Bv /nologo /c /O2 /GL /MT /GS /guard:cf /W4 /EHsc /std:c++17 /DNAPI_VERSION=3 /DNODE_GYP_MODULE_NAME=runtime_lock /I"%TB_HEADERS%\\include\\node" /Fo"%TB_OUT%\\runtime-lock.obj" "%TB_ROOT%\\tools\\native\\runtime-lock.cpp"','if errorlevel 1 exit /b 1','cl /nologo /c /O2 /GL /MT /GS /guard:cf /W4 /DHOST_BINARY=\\\"node.exe\\\" /Fo"%TB_OUT%\\win_delay_load_hook.obj" "%TB_ROOT%\\tools\\native\\win-delay-load-hook.cpp"','if errorlevel 1 exit /b 1','link /nologo /DLL /LTCG /OPT:REF /OPT:ICF /DYNAMICBASE /NXCOMPAT /HIGHENTROPYVA /GUARD:CF /MACHINE:X64 /INCREMENTAL:NO /DELAYLOAD:node.exe /OUT:"%TB_OUT%\\runtime-lock.node" "%TB_OUT%\\runtime-lock.obj" "%TB_OUT%\\win_delay_load_hook.obj" "%TB_HEADERS%\\x64\\node.lib" kernel32.lib advapi32.lib delayimp.lib','if errorlevel 1 exit /b 1');
 }
 command.push('exit /b 0');run(command,'build-'+target+'.cmd');
 const artifact=path.join(out,target==='launcher'?'TeraToolbox.exe':'runtime-lock.node');return{artifact,sha256:sha(fs.readFileSync(artifact)),output:out};
 function run(lines,name){const file=path.join(out,name);fs.writeFileSync(file,lines.join('\r\n')+'\r\n');const r=cp.spawnSync('cmd.exe',['/d','/v:off','/c',file],{cwd:out,env:{...process.env,TB_ROOT:root,TB_OUT:out,TB_VS:vs,TB_HEADERS:headers||''},encoding:'utf8',windowsHide:true,timeout:120000,maxBuffer:16777216});fs.writeFileSync(path.join(out,name+'.log'),(r.stdout||'')+(r.stderr||''));if(r.status!==0)throw Error('Native build failed ('+r.status+'). See '+name+'.log: '+(r.stderr||r.stdout||''));}
}
module.exports={buildNative,ownedProductionBootstrap,ownedRuntimeBootstrap,ownedRecoveryHelper,ownedRecoveryLock};
if(require.main===module){const args=process.argv.slice(2),value=k=>{const n=args.indexOf(k);return n<0?undefined:args[n+1];};try{console.log(JSON.stringify(buildNative({output:value('--output'),target:value('--target')||'launcher',version:value('--version')||'2.0.0',tests:args.includes('--tests'),headers:value('--headers')})));}catch(error){console.error(error.message);process.exitCode=1;}}
