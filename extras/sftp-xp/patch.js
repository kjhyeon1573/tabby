// tabby-sftp-xp 1.4.1: SFTP 탐색기를 새 탭 대신 SSH 탭의 오른쪽 분할로 열고, 닫기 버튼을 붙인다.
// 파일 편집기도 새 탭 대신 그 패널의 파일 목록 아래에 연다 (한 번에 하나).
// 원격 폴더 우클릭 메뉴에 "로컬에 마운트"를 넣는다 (mount.js, mount-helper.js; rclone 필요.
// Windows는 WinFsp, Linux는 fuse3, macOS는 nfsmount를 쓰므로 rclone 공식 바이너리 필요: Homebrew판은 마운트 불가).
// 플러그인을 업데이트하거나 다시 설치하면 사라지므로 그때 다시 실행: node patch.js  (실행 후 Tabby 재시작)
// 되돌리기: dist/index.js.orig 를 index.js 로 복사
const fs = require('fs')
const path = require('path')

const file = process.argv[2] ||
    path.join(
        process.platform === 'win32' ? process.env.APPDATA
            : process.platform === 'darwin' ? path.join(require('os').homedir(), 'Library/Application Support')
            : process.env.XDG_CONFIG_HOME || path.join(require('os').homedir(), '.config'),
        'tabby/plugins/node_modules/tabby-sftp-xp/dist/index.js')
let source = fs.readFileSync(file, 'utf8')
if (source.includes('__sftpXpPane')) {
    source = fs.readFileSync(file + '.orig', 'utf8')   // 이미 고친 파일이면 원본에서 다시 시작
}
const original = source

function replaceOnce (from, to) {
    const count = source.split(from).length - 1
    if (count !== 1) {
        console.error(`expected 1 match, found ${count} (plugin version changed?): ${from.slice(0, 80)}`)
        process.exit(1)
    }
    source = source.replace(from, () => to)
}

// 버튼을 다시 누르면 열려 있던 패널을 닫는다
replaceOnce(
    'async function rL(e){try{',
    'async function rL(e){if(e.__sftpXpPane){await e.__sftpXpPane.closePane();return}try{',
)

// SSH 터미널의 오른쪽에 분할로 연다 (분할 탭 안이 아니면 예전처럼 새 탭)
replaceOnce(
    'this.app.openNewTabRaw({type:tK,inputs:{remoteFs:s,remoteLabel:l,remoteHost:c}})',
    '(()=>{let p={type:tK,inputs:{remoteFs:s,remoteLabel:l,remoteHost:c}};' +
    'if(!e.parent?.addTab)return void this.app.openNewTabRaw(p);' +
    'let x=this.app.tabsService.create(p);e.__sftpXpPane=x;' +
    'x.destroyed$.subscribe(()=>{e.__sftpXpPane===x&&(e.__sftpXpPane=null)});' +
    'e.parent.addTab(x,e,"r")})()',
)

// SSH 터미널이 닫히면 패널도 닫는다 (저장 안 한 내용이 있는 편집기는 남긴다)
replaceOnce(
    'detach(e){let t=rE(this,rk).get(e);',
    'detach(e){setTimeout(()=>{let x=e.__sftpXpPane,d=x?.__sftpXpEditor;d&&!d.dirty&&d.destroy(),x?.destroy()});let t=rE(this,rk).get(e);',
)

replaceOnce('title="Open SFTP-XP in a new tab using this SSH connection"', 'title="Open or close the SFTP-XP panel"')

// 패널 위쪽 제목 줄과 닫기 버튼
replaceOnce(
    'template:\'<div class="explorer-tab">\\n',
    'template:\'<div class="explorer-tab" style="flex-direction:column">\\n' +
    '  <div style="display:flex;align-items:center;flex:none;height:30px;padding:0 4px 0 10px;border-bottom:1px solid var(--sftp-border)">' +
    '<span style="flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{{ title }}</span>' +
    '<button type="button" class="btn btn-sm btn-link sftp-xp-close" title="Close" (click)="$event.stopPropagation(); closePane()"><i class="fas fa-times"></i></button></div>\\n',
)
// 제목 줄이 생겼으니 목록은 남은 높이만 쓴다
replaceOnce('.panel-container{display:flex;width:100%;height:100%;', '.panel-container{display:flex;width:100%;height:auto;')

// 편집기를 파일 목록 아래에 연다. 다른 파일이 열려 있으면 (저장 확인 후) 바꾼다
replaceOnce(
    'this.app.openNewTabRaw({type:ta,inputs:{fs:this.fs,filePath:e.path,fileName:e.name}})',
    'await openEditor(this,{type:ta,inputs:{fs:this.fs,filePath:e.path,fileName:e.name}})',
)
replaceOnce(
    'async function rL(e){',
    'async function openEditor(t,p){' +
    'let a=t.app.activeTab,l=(a?.getAllTabs?.()??[]).filter(e=>e instanceof tK),f=a?.getFocusedTab?.(),' +
    'x=l.find(e=>e.remoteFs===t.fs)??(l.includes(f)?f:l[0]);' +
    'if(!x?.parent?.addTab)return void t.app.openNewTabRaw(p);' +
    'let o=x.__sftpXpEditor;' +
    'if(o){if(o.fs===p.inputs.fs&&o.filePath===p.inputs.filePath)return void x.parent.focus(o);' +
    'if(!await o.canClose())return;o.destroy()}' +
    'let d=t.app.tabsService.create(p);x.__sftpXpEditor=d;' +
    'd.destroyed$.subscribe(()=>{x.__sftpXpEditor===d&&(x.__sftpXpEditor=null)});' +
    'await x.parent.addTab(d,x,"b")}async function rL(e){',
)
// 패널을 닫을 때 편집기도 (저장 확인 후) 닫는다
replaceOnce(
    'class tK extends y.BaseTabComponent{',
    'class tK extends y.BaseTabComponent{async closePane(){let d=this.__sftpXpEditor;if(d&&!await d.canClose())return;d?.destroy(),this.destroy()}',
)
// 편집기의 Close / Save & close 는 원래 별도 탭일 때만 동작한다
replaceOnce('async close(){await this.app.closeTab(this,!0)}',
    'async close(){this.parent?await this.canClose()&&this.destroy():await this.app.closeTab(this,!0)}')
replaceOnce('await e$(this,to,t_).call(this),await this.app.closeTab(this,!1))}',
    'await e$(this,to,t_).call(this),this.parent?this.destroy():await this.app.closeTab(this,!1))}')

// 마운트 메뉴
replaceOnce('rE(this,rk).get(e)?.remoteFileSystems.add(s),',
    's.__sftpXpInfo=sftpXpMount.describe(e),rE(this,rk).get(e)?.remoteFileSystems.add(s),')
replaceOnce('showEmptyAreaMenu(e){', 'goTo(e){return iS(this,iH,i4).call(this,e)}showEmptyAreaMenu(e){')
replaceOnce('{label:"Refresh",click:()=>this.refresh()}];this.clipboard.get()&&t.push(',
    '{label:"Refresh",click:()=>this.refresh()},...sftpXpMount.reveal(this,this.path),...sftpXpMount.menu(this,this.path)];this.clipboard.get()&&t.push(')
replaceOnce('{label:"Copy Path",click:()=>this.copyPath(e)}]:[',
    '{label:"Copy Path",click:()=>this.copyPath(e)},...sftpXpMount.reveal(this,e.path),...sftpXpMount.menu(this,e.path)]:[')
replaceOnce('{label:"Copy Path",click:()=>this.copyPath(e)}];this.platform.popupContextMenu(r,t)',
    '{label:"Copy Path",click:()=>this.copyPath(e)},...sftpXpMount.reveal(this,e.path,!0)];this.platform.popupContextMenu(r,t)')
replaceOnce('`Delete ${e.length} items?`;', '`Delete ${e.length} items?`;t+=sftpXpMount.deleteWarning(this,e);')
replaceOnce('iR([(0,g.Input)()],i5.prototype,"remoteLabel",void 0),',
    'iR([(0,g.Input)()],i5.prototype,"remoteLabel",void 0),iR([(0,g.Input)()],i5.prototype,"localPanel",void 0),')
replaceOnce('[fs]="localFs" side="local"', '#localPanel [fs]="localFs" side="local"')
replaceOnce('side="remote"', 'side="remote" [localPanel]="localPanel"')
// 탐색기(Finder, 파일 관리자)에서 끌어다 놓기
replaceOnce('t.isDirectory&&this.dragDrop.get()&&(', 't.isDirectory&&(this.dragDrop.get()||sftpXpMount.hasFiles(e))&&(')
replaceOnce('onListDragOver(e){this.dragDrop.get()&&(', 'onListDragOver(e){(this.dragDrop.get()||sftpXpMount.hasFiles(e))&&(')
replaceOnce('this.dragOverEntryPath=null,await iS(this,i1,rl).call(this,t.path,t))',
    'this.dragOverEntryPath=null,sftpXpMount.hasFiles(e)?await sftpXpMount.dropFiles(this,e,t.path):await iS(this,i1,rl).call(this,t.path,t))')
replaceOnce('this.isListDropTarget=!1,await iS(this,i1,rl).call(this,this.path)}',
    'this.isListDropTarget=!1,sftpXpMount.hasFiles(e)?await sftpXpMount.dropFiles(this,e,this.path):await iS(this,i1,rl).call(this,this.path)}')
source = fs.readFileSync(path.join(__dirname, 'mount.js'), 'utf8') + source
fs.copyFileSync(path.join(__dirname, 'mount-helper.js'), path.join(path.dirname(file), 'sftp-xp-mount-helper.js'))

if (!original.includes('__sftpXpPane')) {
    fs.writeFileSync(file + '.orig', original)
}
fs.writeFileSync(file, source)
console.log('patched')
