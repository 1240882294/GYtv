# 来源与许可说明

本仓库是 **DecoTV v1.5.0** 的源码副本与部署文件，用于自建镜像，未修改任何上游代码。

| 项 | 值 |
|---|---|
| 上游仓库 | https://github.com/Decohererk/DecoTV |
| 版本 | v1.5.0（tag `v1.5.0`，commit `ad0a98b163b2ac2264431d0652f8b900dc66920d`） |
| 拉取日期 | 2026-12-11 |
| 原始许可证 | **CC BY-NC-SA 4.0**（Attribution-NonCommercial-ShareAlike 4.0 International），见 `LICENSE`，未改动 |
| 上游说明 | 已移至 `docs/上游README.md` |

## 许可要点（CC BY-NC-SA 4.0）

- **署名**：再分发须保留原作者署名与本说明，不得移除 `LICENSE`。
- **非商业**：不得用于商业目的（含广告、付费、导流变现的公开服务）。
- **相同方式共享**：修改后再分发必须沿用 CC BY-NC-SA 4.0。

## 本仓库新增的文件

- `docker-compose.yml` —— 部署文件，镜像指向 `ghcr.io/1240882294/decotv:latest`，卷、端口、环境变量与上游部署示例一致。
- `NOTICE-来源说明.md` —— 本文件。
- `.github/workflows/decotv-image.yml` —— 构建并推送多架构镜像到 GHCR。
