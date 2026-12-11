# TMDB 元数据部署说明

## 环境变量

- `TMDB_API_KEY`
  - TMDB v3 API Key。未配置时 TMDB 能力会静默降级。
- `TMDB_PROXY`
  - TMDB 正向代理地址，例如 `http://127.0.0.1:7890`。
- `TMDB_REVERSE_PROXY`
  - TMDB 反向代理地址，例如 `https://tmdb.example.com`。
  - 优先级高于 `TMDB_PROXY`。

## 部署建议

- `TMDB_REVERSE_PROXY` 和 `TMDB_PROXY` 至少建议配置一项，以便中国大陆环境稳定访问 TMDB。
- 业务代码默认通过项目内图片代理访问 TMDB 图片，不依赖浏览器直连 TMDB CDN。
