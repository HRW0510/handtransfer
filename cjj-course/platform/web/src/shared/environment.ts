import type { ClientMode } from './api';

export interface ClassroomEnvironmentCopy {
  badge: string;
  studentFooter: string;
  teacherNotice: string;
  teacherFooter: string;
  feedbackSuccess: string;
  feedbackLoading: string;
  feedbackLoaded: string;
  operationSuccess: string;
  captionStream: string;
}

/** Display copy derives only from the connected API mode, never from the URL. */
export function classroomEnvironment(mode: ClientMode | undefined): ClassroomEnvironmentCopy {
  if (!mode) return {
    badge: '等待连接',
    studentFooter: '等待连接课堂后端 · 尚未确定数据存储环境 · 无生产登录、实际媒体或 WebSocket',
    teacherNotice: '等待连接课堂后端，尚未确定数据环境 · 无生产登录、实际媒体或 WebSocket。',
    teacherFooter: '等待连接课堂后端 · 尚未确定数据存储环境 · 无生产登录、实际媒体或 WebSocket',
    feedbackSuccess: '等待连接，反馈尚未提交。',
    feedbackLoading: '等待连接后读取反馈',
    feedbackLoaded: '等待连接后读取反馈',
    operationSuccess: '等待连接，操作尚未提交。',
    captionStream: '等待连接',
  };
  if (mode === 'mock') return {
    badge: 'Mock 演示环境',
    studentFooter: '内容跟随教师现场进度 · 本地 Mock 内存数据，重启后清空 · 虚构身份非生产登录 · 无实际媒体或 WebSocket',
    teacherNotice: '本机 Mock · 虚构身份与内存数据，重启后清空 · PPT 为冻结文本占位，无真实授课或手语媒体、生产登录或 WebSocket。教师显示名接口待接入，当前显示教师 ID。',
    teacherFooter: '冻结课件与术语可追溯 · Mock 内存数据重启后丢失 · 虚构身份非生产登录 · 不提供实际媒体、WebSocket、评分、排名或证书',
    feedbackSuccess: '反馈已提交至 Mock。',
    feedbackLoading: '正在从 Mock 内存读取反馈',
    feedbackLoaded: '已从 Mock 内存读取反馈',
    operationSuccess: '操作已被 Mock 接受，课堂状态以同步快照为准。',
    captionStream: 'Mock 文本流',
  };
  return {
    badge: '持久化开发环境 · 本机 PostgreSQL',
    studentFooter: '内容跟随教师现场进度 · 数据来自本机 PostgreSQL 开发实例 · API 重启不等于数据丢失；退出默认独立演示会清理其数据库，不承诺演示脚本跨次自动恢复 · 开发身份非生产登录 · 无实际媒体或 WebSocket',
    teacherNotice: '持久化开发 · 数据来自本机 PostgreSQL 开发实例 · API 重启不等于数据丢失；退出默认独立演示会清理其数据库，不承诺演示脚本跨次自动恢复 · 开发身份非生产登录 · PPT 为冻结文本占位，无实际媒体或 WebSocket。教师显示名接口待接入，当前显示教师 ID。',
    teacherFooter: '冻结课件与术语可追溯 · 数据存于本机 PostgreSQL 开发实例 · API 重启不清库；退出默认独立演示会清理其数据库，不承诺演示脚本跨次自动恢复 · 开发身份非生产登录 · 不提供实际媒体、WebSocket、评分、排名或证书',
    feedbackSuccess: '反馈已提交至本机 PostgreSQL 开发实例。',
    feedbackLoading: '正在从本机 PostgreSQL 开发实例读取反馈',
    feedbackLoaded: '已从本机 PostgreSQL 开发实例读取反馈',
    operationSuccess: '操作已被持久化开发后端接受，课堂状态以同步快照为准。',
    captionStream: '持久化开发快照文本',
  };
}

export const professionalReviewBoundary = '专业解释审核不等于手语可懂；手语资源需另行审核，资源存在也不代表学生已理解。';
