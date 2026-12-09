# 友友圈圈

朋友聚会照片的加密记忆相册。

- 页面：GitHub Pages 静态站
- 照片：浏览器端 AES-GCM 加密后上传
- 归档：GitHub Actions 每 5 分钟把临时加密文件搬进 `media/records/`
- 仓库不保存明文密码、朋友姓名、聚会名称或照片文字

管理操作在本地 `products/友友圈圈` 与 `tools/youyou_admin.mjs` 中完成。
