#!/bin/bash
# LapBLUE WebUI - Debian 环境部署脚本
# 在项目根目录执行: bash setup.sh

set -e

echo "=== 1. 安装系统依赖 ==="
sudo apt-get update
sudo apt-get install -y \
    build-essential \
    python3 \
    make \
    g++ \
    curl \
    fish

echo "=== 2. 安装 Node.js 22.x ==="
if ! command -v node &>/dev/null || [[ $(node -e "process.exit(process.version.slice(1).split('.')[0] < 18 ? 1 : 0)" 2>/dev/null; echo $?) -eq 1 ]]; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
    sudo apt-get install -y nodejs
else
    echo "Node.js 已安装: $(node -v)"
fi

echo "=== 3. 安装 NPM 包依赖 ==="
npm install

echo ""
echo "=== 完成！启动方式: node server.js ==="
