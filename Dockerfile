# ---------- stage 1: build the React/Vite frontend ----------
FROM node:22-alpine AS web

# 国内部署机直连 registry.npmjs.org 慢且不稳；用镜像源，锁文件是 v9 无 tarball 绝对地址，
# 换 registry 不影响 --frozen-lockfile 的完整性校验。
ARG NPM_REGISTRY=https://registry.npmmirror.com
RUN npm config set registry "$NPM_REGISTRY" \
    && npm install -g pnpm@11.8.0
WORKDIR /web
COPY frontend/package.json frontend/pnpm-lock.yaml frontend/pnpm-workspace.yaml ./
RUN pnpm config set registry "$NPM_REGISTRY" \
    && pnpm install --frozen-lockfile --config.minimumReleaseAge=0
COPY frontend/ ./
RUN pnpm build

# ---------- stage 2: FastAPI backend + built frontend ----------
FROM python:3.13-slim AS api

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1
# 同上：国内部署机走腾讯云 pypi 镜像。
ARG PYPI_INDEX=https://mirrors.tencent.com/pypi/simple
# uv 版本号从 0.9.x 直接跳到 0.10.x，写 ">=0.24" 会匹配不到任何版本（0.24 < 0.9）。
# 锁文件是 revision 3，需要较新的 uv；这里钉在本地验证过的版本。
RUN pip install --no-cache-dir --index-url "$PYPI_INDEX" "uv==0.9.5"

WORKDIR /workspace/backend
COPY backend/pyproject.toml backend/uv.lock ./
# pyproject 声明 readme = "README.md"，但本仓库铁律禁止任何 .md 入库
# （.gitignore + .githooks/pre-commit），所以构建上下文里没有这个文件。
# uv 只把它当项目元数据读取，内容不参与运行；这里生成占位文件让构建自洽。
RUN printf '# trace-planner-backend\n' > README.md
ENV UV_DEFAULT_INDEX="$PYPI_INDEX"
RUN uv sync --frozen --no-dev --no-install-project

COPY backend/ ./
COPY --from=web /web/dist /workspace/frontend/dist

RUN useradd --create-home --uid 10001 --user-group trace \
    && mkdir -p /workspace/backend/data \
    && chown -R trace:trace /workspace
USER trace

EXPOSE 8010
HEALTHCHECK --interval=20s --timeout=5s --start-period=15s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8010/api/health', timeout=3)"
CMD [".venv/bin/uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8010"]
