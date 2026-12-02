-- 0003 Issue #10 管理员二次验证改为服务端标志：sessions 表新增
-- admin_verified_until（timestamp with time zone，可空）。
-- 旧版 gate 把 wi_admin_gate cookie 设为与会话 token 相同的值，客户端可
-- 自行伪造；新版验证状态只存在服务端会话行上，由管理员密码二次确认后
-- 写入（有效期 30 分钟，见 src/server/session.ts），客户端 cookie 里只有
-- 随机会话 token。NULL = 未验证；登出删除会话行即失效。
-- 本迁移只加一列，不碰任何行数据；存量会话默认未验证，下次进入管理区时
-- 重新输入密码即可。
ALTER TABLE "sessions" ADD COLUMN "admin_verified_until" timestamp with time zone;
