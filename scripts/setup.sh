#!/usr/bin/env bash
# Word Island 一键部署（Issue #108）：Docker Compose 一键启动。
#
# 用法（在仓库根目录，或任意目录）：
#   bash scripts/setup.sh
#
# 依次做：检查 docker 与 `docker compose` v2 可用 → 生成 .env（缺失时自动填
# 强随机数据库密码）→ 拉取最新代码 → docker compose up -d --build →
# 等 /api/health 健康检查通过 → 打印访问地址与下一步。
#
# 幂等，可重跑：已有 .env 不会被覆盖，已有密码不会被重置，数据卷 pgdata
# 不会被删除；升级就是再跑一次本脚本。macOS 与 Linux 都能跑（只用
# bash / openssl / curl 等两系统自带工具，不用 Linux 专属工具）。
set -euo pipefail

# 脚本所在仓库的根目录（无论从哪里调用，都以仓库根目录为准）。
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

HEALTH_TIMEOUT_SECONDS=180

die() {
  printf 'setup.sh: 错误：%s\n' "$*" >&2
  exit 1
}

note() {
  printf 'setup.sh: %s\n' "$*"
}

# ---- 1. 检查 docker 与 docker compose v2 ----
command -v docker >/dev/null 2>&1 \
  || die "找不到 docker 命令。请先安装 Docker（Mac：Docker Desktop，Linux：docker engine），再重跑本脚本。"
docker compose version >/dev/null 2>&1 \
  || die "找不到 docker compose v2（docker compose version 失败）。请升级到自带 compose v2 的 Docker（Docker Desktop / docker-ce 均已内置），不要用已废弃的 docker-compose v1。"
docker info >/dev/null 2>&1 \
  || die "Docker 守护进程未运行。请先启动 Docker（Mac：打开 Docker Desktop，等鲸鱼图标就绪），再重跑本脚本。"

# ---- 2. 拉取最新代码（在 git 仓库里时才做；失败必须报错，不静默跳过）----
if [ -d .git ]; then
  note "拉取最新代码（git pull --ff-only）……"
  git pull --ff-only \
    || die "git pull 失败（可能有本地未提交改动、冲突或网络问题）。请先处理后再重跑；本次部署未启动，现有容器与数据不受影响。"
else
  note "当前目录不是 git 仓库，跳过 git pull。"
fi

# ---- 3. 生成 .env（缺失才新建；已有文件只补缺失的密码，绝不重置已有值）----
# 强随机密码：只含十六进制字符，拼进 DATABASE_URL 时无需转义。
# 首选 openssl（Mac 与多数 Linux 自带），没有时退到 /dev/urandom。
gen_password() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24
  else
    LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 48 || true
  fi
}

# 把 .env 里指定 key 的值替换成新值（key 不存在则追加；其他行原样保留）。
set_env_value() {
  local file="$1" key="$2" value="$3" tmp
  tmp="$(mktemp)"
  grep -v "^${key}=" "$file" > "$tmp" || true
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  mv "$tmp" "$file"
}

GENERATED_PASSWORD=0
if [ ! -f .env ]; then
  [ -f .env.example ] \
    || die "找不到 .env.example，无法生成 .env。请确认在 Word Island 仓库根目录运行本脚本。"
  cp .env.example .env
  note "已从 .env.example 生成 .env。"
fi

# POSTGRES_PASSWORD 为空或缺失时才生成；已有密码一律保留。
CURRENT_PASSWORD="$(grep -E '^POSTGRES_PASSWORD=' .env | head -n 1 | cut -d= -f2- | tr -d '[:space:]' | tr -d '"' | tr -d "'")"
if [ -z "${CURRENT_PASSWORD:-}" ]; then
  NEW_PASSWORD="$(gen_password)"
  [ "${#NEW_PASSWORD}" -eq 48 ] \
    || die "生成数据库密码失败（长度不是 48 位）。请检查 /dev/urandom 是否可读，或安装 openssl 后重跑。"
  set_env_value .env POSTGRES_PASSWORD "$NEW_PASSWORD"
  GENERATED_PASSWORD=1
  note "已为 POSTGRES_PASSWORD 生成强随机密码并写入 .env（请勿提交 .env 到仓库）。"
fi

# ---- 4. 启动（构建） ----
note "启动容器（docker compose up -d --build）……"
docker compose up -d --build

# ---- 5. 等应用健康检查通过（/api/health：库正常才返回 200） ----
# APP_PORT 取自 .env，未设置默认 3000。
APP_PORT="$(grep -E '^APP_PORT=' .env | head -n 1 | cut -d= -f2- | tr -d '[:space:]' | tr -d '"' | tr -d "'")"
APP_PORT="${APP_PORT:-3000}"
HEALTH_URL="http://localhost:${APP_PORT}/api/health"

health_ok() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS -o /dev/null --max-time 5 "$HEALTH_URL" 2>/dev/null
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O /dev/null --timeout=5 "$HEALTH_URL" 2>/dev/null
  else
    # 无 curl/wget 时退到容器自带的健康检查（Dockerfile 里有 HEALTHCHECK）。
    local container status
    container="$(docker compose ps -q app 2>/dev/null | head -n 1)"
    [ -n "$container" ] || return 1
    status="$(docker inspect -f '{{.State.Health.Status}}' "$container" 2>/dev/null)"
    [ "$status" = "healthy" ]
  fi
}

note "等待应用健康检查通过（${HEALTH_URL}，最多 ${HEALTH_TIMEOUT_SECONDS} 秒）……"
HEALTH_DEADLINE=$((SECONDS + HEALTH_TIMEOUT_SECONDS))
while [ "$SECONDS" -lt "$HEALTH_DEADLINE" ]; do
  if health_ok; then
    break
  fi
  sleep 5
done
if ! health_ok; then
  printf 'setup.sh: 错误：应用在 %s 秒内未通过健康检查。查看日志：\n' "$HEALTH_TIMEOUT_SECONDS" >&2
  docker compose ps >&2
  docker compose logs --tail=50 app >&2
  exit 1
fi

# ---- 6. 打印访问地址与下一步 ----
LAN_IP=""
if command -v ipconfig >/dev/null 2>&1; then
  LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || true)"
fi
if [ -z "$LAN_IP" ] && command -v hostname >/dev/null 2>&1; then
  LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
fi

printf '\n部署成功！\n'
printf '  访问地址：http://localhost:%s\n' "$APP_PORT"
if [ -n "$LAN_IP" ]; then
  printf '  局域网地址：http://%s:%s（同一 Wi-Fi 下的手机可直接打开）\n' "$LAN_IP" "$APP_PORT"
fi
printf '下一步：\n'
printf '  1. 打开上面地址，第一个注册的账号自动成为管理员。\n'
printf '  2. 查看日志：docker compose logs -f app\n'
printf '  3. 升级：再跑一次 bash scripts/setup.sh（不重置密码、不丢数据）。\n'
printf '  4. 停止：docker compose down（数据保留在 pgdata 卷里；加 -v 会删数据，慎用）。\n'
if [ "$GENERATED_PASSWORD" = "1" ]; then
  printf '提示：数据库密码已生成在 .env 里（POSTGRES_PASSWORD），请妥善保管，不要提交到仓库。\n'
fi
