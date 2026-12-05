#!/usr/bin/env bash
# Word Island 生产备份（Issue #109）
#
# 对 app_db 做 pg_dump（custom 格式，-Fc），可选再打包一份 pgdata 卷 tar。
# 两种跑法：
#   compose —— 在宿主机上跑，`docker compose exec db pg_dump ...`（Docker 部署，
#              如树莓派方案一）；备份文件落在宿主机 BACKUP_DIR 里。
#   direct  —— 直连 DATABASE_URL（或 PG* 环境变量）跑本地 pg_dump
#              （不用 Docker 的部署，如树莓派方案二；本地开发演练也用它）。
# 模式默认 auto：docker compose 能连上 db 就用 compose，否则用 direct。
#
# 保留策略：7 天日备 + 4 周周备。每周 BACKUP_WEEKLY_DOW（默认 7=周日）
# 的日备会硬链接一份周备副本；过期文件由本次运行自动清理
# （日备保留 BACKUP_KEEP_DAILY_DAYS 天，周备保留 BACKUP_KEEP_WEEKLY_DAYS 天）。
#
# 用法：
#   bash scripts/backup.sh [--mode compose|direct|auto] [--dir DIR]
#                     [--include-volume] [--no-cleanup] [--cleanup-only]
# 环境变量见 --help。注意：本脚本绝不在输出里打印 DATABASE_URL 等凭证。
#
# 恢复方法见 docs/backup.md；不要对生产库直接跑恢复，先在空库演练。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"

# ---------- 默认值（环境变量可覆盖，命令行参数优先级最高） ----------
BACKUP_MODE="${BACKUP_MODE:-auto}"                 # auto | compose | direct
BACKUP_DIR="${BACKUP_DIR:-$REPO_ROOT/backups}"     # 备份输出目录
BACKUP_KEEP_DAILY_DAYS="${BACKUP_KEEP_DAILY_DAYS:-7}"
BACKUP_KEEP_WEEKLY_DAYS="${BACKUP_KEEP_WEEKLY_DAYS:-28}"
BACKUP_WEEKLY_DOW="${BACKUP_WEEKLY_DOW:-7}"        # date +%u：1=周一 … 7=周日
BACKUP_INCLUDE_VOLUME="${BACKUP_INCLUDE_VOLUME:-0}" # 1=同时打包 pgdata 卷
POSTGRES_USER="${POSTGRES_USER:-postgres}"          # compose 模式的库用户
POSTGRES_DB="${POSTGRES_DB:-app_db}"               # compose 模式的库名
# compose 模式的卷名（默认 <仓库目录名>_pgdata，与 docker compose 的默认
# 项目名规则一致；仓库目录改名后用 PGDATA_VOLUME 显式指定）。
PGDATA_VOLUME="${PGDATA_VOLUME:-$(basename "$REPO_ROOT")_pgdata}"
# direct 模式的宿主机数据目录（仅 direct 模式 + --include-volume 时用）。
PGDATA_DIR="${PGDATA_DIR:-}"
COMPOSE_FILE="${COMPOSE_FILE:-$REPO_ROOT/docker-compose.yml}"
# 显式指定 docker 可执行文件的完整路径（launchd 下 PATH 不含常规位置时用；
# 未设置时脚本按常规路径查找，见 find_docker）。
DOCKER_BIN="${DOCKER_BIN:-}"
# 解析后的 docker 命令（find_docker 的结果），compose / auto 模式使用。
DOCKER_CMD=""
DO_CLEANUP=1
CLEANUP_ONLY=0

usage() {
  cat <<'EOF'
用法：bash scripts/backup.sh [选项]

选项：
  --mode compose|direct|auto   备份方式（默认 auto；也可用 BACKUP_MODE）
  --dir DIR                    备份输出目录（默认 <仓库>/backups；BACKUP_DIR）
  --include-volume             同时打包一份 pgdata 卷 tar（BACKUP_INCLUDE_VOLUME=1）
  --no-cleanup                 本次不清理过期备份
  --cleanup-only               只清理过期备份，不产生新备份
  --help                       显示本帮助

环境变量：
  BACKUP_MODE / BACKUP_DIR / BACKUP_KEEP_DAILY_DAYS（默认 7）
  BACKUP_KEEP_WEEKLY_DAYS（默认 28）/ BACKUP_WEEKLY_DOW（默认 7=周日）
  BACKUP_INCLUDE_VOLUME / POSTGRES_USER（默认 postgres）
  POSTGRES_DB（默认 app_db）/ PGDATA_VOLUME / PGDATA_DIR
  DATABASE_URL（direct 模式；未设置时读 <仓库>/.env 里的 DATABASE_URL 行，
  再未设置则用 PGDATABASE / PGUSER / PGHOST 等 libpq 环境变量）
  COMPOSE_FILE（默认 <仓库>/docker-compose.yml）
  DOCKER_BIN（compose / auto 模式；显式指定 docker 可执行文件完整路径，
  未设置时脚本先查 PATH，再按 /usr/local/bin、/opt/homebrew/bin、
  ~/.local/bin 的顺序找 docker）

保留策略：7 天日备 + 4 周周备；周备是周日那份日备的硬链接，不占双倍空间。
EOF
}

die() {
  echo "backup: 错误：$*" >&2
  exit 1
}

# ---------- 参数解析 ----------
while [ $# -gt 0 ]; do
  case "$1" in
    --mode)
      [ $# -ge 2 ] || die "--mode 需要一个值"
      BACKUP_MODE="$2"; shift 2 ;;
    --mode=*)
      BACKUP_MODE="${1#--mode=}"; shift ;;
    --dir)
      [ $# -ge 2 ] || die "--dir 需要一个值"
      BACKUP_DIR="$2"; shift 2 ;;
    --dir=*)
      BACKUP_DIR="${1#--dir=}"; shift ;;
    --include-volume)
      BACKUP_INCLUDE_VOLUME=1; shift ;;
    --no-cleanup)
      DO_CLEANUP=0; shift ;;
    --cleanup-only)
      CLEANUP_ONLY=1; shift ;;
    --help|-h)
      usage; exit 0 ;;
    *)
      die "未知参数：$1（见 --help）" ;;
  esac
done

case "$BACKUP_MODE" in
  auto|compose|direct) ;;
  *) die "BACKUP_MODE 非法：$BACKUP_MODE（应为 auto|compose|direct）" ;;
esac

# ---------- 工具函数 ----------
# 从连接串里取库名（去掉 ?query 部分后取最后一个 / 之后的内容）。
# 注意：绝不打印连接串本身。
db_name_from_url() {
  local url="$1"
  local no_query="${url%%\?*}"
  local name="${no_query##*/}"
  printf '%s' "$name"
}

# direct 模式：DATABASE_URL 未设置时，从仓库 .env 里只读 DATABASE_URL 这一行。
load_database_url_from_dotenv() {
  [ -n "${DATABASE_URL:-}" ] && return 0
  local env_file="$REPO_ROOT/.env"
  [ -f "$env_file" ] || return 0
  local line
  line="$(grep -E '^(export[[:space:]]+)?DATABASE_URL=' "$env_file" | tail -n 1 || true)"
  [ -n "$line" ] || return 0
  local value="${line#*=}"
  value="${value#\"}"; value="${value%\"}"
  value="${value#\'}"; value="${value%\'}"
  DATABASE_URL="$value"
}

# 找到 docker 可执行文件，输出完整路径；找不到返回 1（不直接 die，
# auto 模式要靠它判断是否回退到 direct）。
# 优先级：DOCKER_BIN（显式指定）> PATH 里的 docker > 常规安装位置。
# 背景（Issue #120）：launchd 的默认 PATH 只有
# /usr/bin:/bin:/usr/sbin:/sbin，Docker Desktop 的 docker 常在
# /usr/local/bin（Intel）或 /opt/homebrew/bin（Apple Silicon），
# 有的安装在 ~/.local/bin；只靠 `command -v docker` 在 launchd 下
# 找不到。plist 的值不支持 $HOME 展开，所以脚本自己按常规路径找。
find_docker() {
  if [ -n "${DOCKER_BIN:-}" ]; then
    if [ -x "$DOCKER_BIN" ]; then
      printf '%s\n' "$DOCKER_BIN"
      return 0
    fi
    echo "backup: 错误：DOCKER_BIN 不可执行：$DOCKER_BIN" >&2
    return 1
  fi
  if command -v docker >/dev/null 2>&1; then
    command -v docker
    return 0
  fi
  local candidate
  for candidate in /usr/local/bin/docker /opt/homebrew/bin/docker "${HOME:-}/.local/bin/docker"; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

# 校验 custom 格式备份可读（只读 TOC，不恢复数据）。
# compose 模式在 db 容器内校验：树莓派方案一的宿主机只装 Docker，
# 不装 postgresql-client，宿主机没有 pg_restore；pg_restore --list
# 无文件参数时从 stdin 读。direct 模式用宿主机 pg_restore。
# 失败只返回非零（不直接 die），由调用方先删掉不合格的文件再 die，
# 避免校验失败的备份顶着完整文件名留在原地。
verify_dump() {
  local file="$1"
  if [ ! -s "$file" ]; then
    echo "backup: 错误：备份文件为空：$file" >&2
    return 1
  fi
  case "$BACKUP_MODE" in
    compose)
      "$DOCKER_CMD" compose -f "$COMPOSE_FILE" exec -T db pg_restore --list \
        < "$file" >/dev/null || {
        echo "backup: 错误：备份文件校验失败（容器内 pg_restore --list）：$file" >&2
        return 1
      }
      ;;
    *)
      pg_restore --list "$file" >/dev/null || {
        echo "backup: 错误：备份文件校验失败（pg_restore --list）：$file" >&2
        return 1
      }
      ;;
  esac
}

# 清理过期备份：日备超 BACKUP_KEEP_DAILY_DAYS 天、周备超
# BACKUP_KEEP_WEEKLY_DAYS 天的删掉。只删本脚本命名规则的文件。
# 临时文件（.tmp）正常由 trap 清理；这里顺带删超期的残留临时文件
# （如脚本被 SIGKILL 时 trap 来不及跑），避免永久累积。
cleanup_old_backups() {
  local db_name="$1"
  echo "backup: 清理过期备份（日备 > ${BACKUP_KEEP_DAILY_DAYS} 天，周备 > ${BACKUP_KEEP_WEEKLY_DAYS} 天）…"
  find "$BACKUP_DIR" -maxdepth 1 -type f \
    \( -name "${db_name}-daily-*.dump" -o -name "${db_name}-daily-*-pgdata.tar.gz" \
       -o -name ".${db_name}-daily-*.dump.tmp" -o -name ".${db_name}-daily-*-pgdata.tar.gz.tmp" \) \
    -mtime "+${BACKUP_KEEP_DAILY_DAYS}" -print -delete
  find "$BACKUP_DIR" -maxdepth 1 -type f \
    \( -name "${db_name}-weekly-*.dump" -o -name "${db_name}-weekly-*-pgdata.tar.gz" \) \
    -mtime "+${BACKUP_KEEP_WEEKLY_DAYS}" -print -delete
}

# 周备：把今天的日备硬链接一份周备名（同目录同文件系统，不占双倍空间）；
# 硬链接失败时退回复制。
make_weekly_copy() {
  local daily_file="$1"
  local weekly_file="$2"
  if [ -e "$weekly_file" ]; then
    echo "backup: 本周周备已存在，跳过：$weekly_file"
    return 0
  fi
  if ln "$daily_file" "$weekly_file" 2>/dev/null; then
    echo "backup: 已生成周备（硬链接）：$weekly_file"
  else
    cp "$daily_file" "$weekly_file"
    echo "backup: 硬链接失败，已复制生成周备：$weekly_file"
  fi
}

# ---------- 主流程 ----------
mkdir -p "$BACKUP_DIR"

# direct 模式先确定库名（用于文件名）；compose 模式库名即 POSTGRES_DB。
DB_NAME="$POSTGRES_DB"
if [ "$BACKUP_MODE" = "direct" ]; then
  load_database_url_from_dotenv
  if [ -n "${DATABASE_URL:-}" ]; then
    DB_NAME="$(db_name_from_url "$DATABASE_URL")"
  elif [ -n "${PGDATABASE:-}" ]; then
    DB_NAME="$PGDATABASE"
  fi
  [ -n "$DB_NAME" ] || die "direct 模式需要 DATABASE_URL 或 PGDATABASE"
fi

# auto 模式：docker compose 能连上 db 就用 compose，否则用 direct。
if [ "$BACKUP_MODE" = "auto" ]; then
  if [ -n "${DOCKER_BIN:-}" ]; then
    # 显式指定的 docker 找不到是配置错误，不静默回退 direct。
    DOCKER_CMD="$(find_docker)" || die "找不到 docker：DOCKER_BIN=$DOCKER_BIN"
  else
    DOCKER_CMD="$(find_docker 2>/dev/null)" || DOCKER_CMD=""
  fi
  if [ -n "$DOCKER_CMD" ] \
      && "$DOCKER_CMD" compose -f "$COMPOSE_FILE" exec -T db true >/dev/null 2>&1; then
    BACKUP_MODE="compose"
  else
    BACKUP_MODE="direct"
    load_database_url_from_dotenv
    if [ -n "${DATABASE_URL:-}" ]; then
      DB_NAME="$(db_name_from_url "$DATABASE_URL")"
    elif [ -n "${PGDATABASE:-}" ]; then
      DB_NAME="$PGDATABASE"
    fi
    [ -n "$DB_NAME" ] || die "auto 模式：compose 不可用，且 direct 模式需要 DATABASE_URL 或 PGDATABASE"
  fi
fi
echo "backup: 模式=$BACKUP_MODE 库=$DB_NAME 输出目录=$BACKUP_DIR"

if [ "$CLEANUP_ONLY" -eq 1 ]; then
  cleanup_old_backups "$DB_NAME"
  echo "backup: 仅清理完成。"
  exit 0
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
DAY="$(date +%Y%m%d)"
DAILY_FILE="$BACKUP_DIR/${DB_NAME}-daily-${STAMP}.dump"
WEEKLY_FILE="$BACKUP_DIR/${DB_NAME}-weekly-${DAY}.dump"
TMP_FILE="$BACKUP_DIR/.${DB_NAME}-daily-${STAMP}.dump.tmp"
VOL_TMP_FILE=""
# 任何退出路径（包括 pg_dump 失败、die）都清掉临时文件，避免
# 失败的备份在备份目录里留下残文件永久累积。成功时 TMP_FILE 已被
# mv 走、VOL_TMP_FILE 同理，rm -f 只是空操作。
# 注意：EXIT 陷阱函数的返回状态会成为脚本退出码。无 --include-volume 时
# VOL_TMP_FILE 为空，旧写法 `[ -n ... ] && rm ...` 返回 1，导致备份成功
# 却退出码 1（Issue #119），所以这里始终返回 0。
cleanup_tmp_files() {
  rm -f "$TMP_FILE"
  if [ -n "$VOL_TMP_FILE" ]; then
    rm -f "$VOL_TMP_FILE"
  fi
  return 0
}
trap cleanup_tmp_files EXIT

# 1. pg_dump（custom 格式）。先写临时文件，成功后再原子改名，
#    失败的备份不会留下一个看似完整的文件名。
case "$BACKUP_MODE" in
  compose)
    DOCKER_CMD="$(find_docker)" || die "compose 模式需要 docker 命令（PATH 里找不到，也不在 /usr/local/bin、/opt/homebrew/bin、~/.local/bin；可用 DOCKER_BIN 显式指定完整路径）"
    [ -f "$COMPOSE_FILE" ] || die "找不到 compose 文件：$COMPOSE_FILE"
    "$DOCKER_CMD" compose -f "$COMPOSE_FILE" exec -T db \
      pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc > "$TMP_FILE"
    ;;
  direct)
    command -v pg_dump >/dev/null 2>&1 || die "direct 模式需要 pg_dump 命令"
    if [ -n "${DATABASE_URL:-}" ]; then
      pg_dump "$DATABASE_URL" -Fc -f "$TMP_FILE"
    else
      pg_dump -Fc -f "$TMP_FILE"
    fi
    ;;
esac
mv "$TMP_FILE" "$DAILY_FILE"
# 校验失败时先删掉已改名的文件再 die：不合格的备份不能顶着
# 完整文件名留在原地，紧急恢复时可能被误用。
if ! verify_dump "$DAILY_FILE"; then
  rm -f "$DAILY_FILE"
  die "备份文件校验失败，已删除不合格的备份：$DAILY_FILE"
fi
echo "backup: 已生成：$DAILY_FILE ($(du -h "$DAILY_FILE" | cut -f1))"

# 2. 周备：今天是 BACKUP_WEEKLY_DOW 就硬链接一份周备副本。
if [ "$(date +%u)" = "$BACKUP_WEEKLY_DOW" ]; then
  make_weekly_copy "$DAILY_FILE" "$WEEKLY_FILE"
fi

# 3. 可选：pgdata 卷 tar（二级兜底，权威备份永远是上面的 pg_dump）。
if [ "$BACKUP_INCLUDE_VOLUME" = "1" ]; then
  VOL_DAILY_FILE="$BACKUP_DIR/${DB_NAME}-daily-${STAMP}-pgdata.tar.gz"
  VOL_WEEKLY_FILE="$BACKUP_DIR/${DB_NAME}-weekly-${DAY}-pgdata.tar.gz"
  # 卷 tar 也先写临时文件、成功后再改名：tar 中途失败不能留下一个
  # 不完整的 -pgdata.tar.gz。compose 模式在容器内写 /backup/ 下的
  # 临时文件（即宿主机 BACKUP_DIR），再由宿主机 mv。
  VOL_TMP_FILE="$BACKUP_DIR/.${DB_NAME}-daily-${STAMP}-pgdata.tar.gz.tmp"
  case "$BACKUP_MODE" in
    compose)
      # 卷是运行中数据库的数据目录，tar 只是崩溃一致的快照参考；
      # 恢复以 pg_dump 为准。busybox 镜像首次使用需联网拉取。
      "$DOCKER_CMD" run --rm -v "${PGDATA_VOLUME}:/data:ro" -v "${BACKUP_DIR}:/backup" \
        busybox tar czf "/backup/$(basename "$VOL_TMP_FILE")" -C / data
      ;;
    direct)
      [ -n "$PGDATA_DIR" ] || die "--include-volume + direct 模式需要 PGDATA_DIR（宿主机数据目录）"
      [ -d "$PGDATA_DIR" ] || die "PGDATA_DIR 不存在：$PGDATA_DIR"
      echo "backup: 注意：对运行中的数据目录 tar 只是二级兜底，恢复以 pg_dump 为准；要一份完全一致的卷拷贝请先停库。"
      tar czf "$VOL_TMP_FILE" -C "$(dirname "$PGDATA_DIR")" "$(basename "$PGDATA_DIR")"
      ;;
  esac
  mv "$VOL_TMP_FILE" "$VOL_DAILY_FILE"
  [ -s "$VOL_DAILY_FILE" ] || die "卷备份文件为空：$VOL_DAILY_FILE"
  echo "backup: 已生成卷备份：$VOL_DAILY_FILE ($(du -h "$VOL_DAILY_FILE" | cut -f1))"
  if [ "$(date +%u)" = "$BACKUP_WEEKLY_DOW" ]; then
    make_weekly_copy "$VOL_DAILY_FILE" "$VOL_WEEKLY_FILE"
  fi
fi

# 4. 清理过期备份。
if [ "$DO_CLEANUP" -eq 1 ]; then
  cleanup_old_backups "$DB_NAME"
fi

echo "backup: 完成。"
