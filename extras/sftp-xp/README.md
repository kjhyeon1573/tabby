# tabby-sftp-xp 패치

[tabby-sftp-xp](https://www.npmjs.com/package/tabby-sftp-xp) **1.4.1** 플러그인을 고치는 스크립트입니다.

- SFTP 패널을 새 탭 대신 SSH 탭의 오른쪽 분할로 열고 ✕ 버튼을 붙임. 편집기도 패널 안에서 열림
- 원격 폴더 우클릭 → "로컬에 마운트" (`~/mnt/<프로필>/<폴더>`)
- 로컬 항목 우클릭 → 탐색기 / Finder / 파일 관리자에서 열기
- 탐색기, Finder 등에서 파일을 끌어다 놓아 업로드
- 마운트 자동 해제: SSH 탭을 닫을 때, Tabby를 끌 때, 서버가 약 30초 이상 응답하지 않을 때

## 설치

1. Tabby 설정 → 플러그인에서 `tabby-sftp-xp` 1.4.1 설치
2. Node.js 설치 (`node`가 PATH에 있어야 함)
3. 마운트를 쓰려면 rclone 설치
   - **Windows**: rclone + [WinFsp](https://winfsp.dev)
   - **macOS**: [rclone 공식 바이너리](https://rclone.org/install/). Homebrew판은 마운트를 지원하지 않음. macFUSE는 필요 없음 (`rclone nfsmount` 사용)
   - **Linux**: rclone + `fuse3`
4. 이 폴더에서 `node patch.js` 실행 후 Tabby 재시작

플러그인을 업데이트하거나 다시 설치하면 4번을 다시 합니다.
플러그인이 다른 곳에 있으면 `node patch.js <dist/index.js 경로>`.
되돌리려면 플러그인의 `dist/index.js.orig`를 `index.js`로 복사합니다.

마운트는 SSH 키로 직접 접속하는 서버만 됩니다. 암호 접속, 암호가 걸린 키, 점프 호스트는 안 됩니다.
서버가 `~/.ssh/known_hosts`에 있어야 하므로, 처음이면 터미널에서 `ssh`로 한 번 접속해 둡니다.

## 테스트 현황

| | Windows | macOS | Linux |
|---|---|---|---|
| 패널, 편집기, 끌어다 놓기 | 확인 | 미확인 | 미확인 |
| 마운트와 해제 | 확인 | 미확인 | 미확인 |
| 서버 무응답 시 자동 해제 | 확인 | 미확인 | 미확인 |

확인할 것:

1. 마운트 (읽기 전용, 쓰기 가능) 후 파일 열기와 저장
2. "마운트 해제"를 누르면 `~/mnt/...` 폴더가 없어지는지
3. SSH 탭을 닫으면 해제되는지
4. 마운트한 채 네트워크나 VPN을 끊으면 1분 안에 해제되는지
5. Finder / 파일 관리자에서 끌어다 놓기
