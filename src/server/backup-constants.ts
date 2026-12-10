/**
 * 备份相关常量（Issue #239）。
 *
 * 注意：不要把这里的常量移回带服务端指令（use server）的文件
 * （如 src/server/actions.ts）。Next.js 要求这类文件只能导出 async
 * 函数，导出数字常量会让运行时加载整个模块失败（"A use server file
 * can only export async functions, found number."），同文件的所有
 * server action（含改密）都会无法执行。
 */
export const MAX_BACKUP_JSON_BYTES = 5 * 1024 * 1024;
