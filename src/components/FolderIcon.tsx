/** 线性青绿文件夹图标：SFTP 目录树 / 文件列表与「选择终端」分组共用 */
export function FolderIcon({ size = 16, className = '' }: { size?: number; className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="var(--teal-text)"
      strokeWidth="1.2"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M1.5 4.2A1.2 1.2 0 0 1 2.7 3h3.4l1.3 1.5h5.9A1.2 1.2 0 0 1 14.5 5.7v6.6a1.2 1.2 0 0 1-1.2 1.2H2.7a1.2 1.2 0 0 1-1.2-1.2z" />
    </svg>
  );
}
