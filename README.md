# 批量 markdown 转 pdf

## 从语雀批量下载md

```bash
npm i -g yuque-dl
yuque-dl --token xx --incremental true "https://www.yuque.com/yuque/thyzgp"

# 可参考此脚本，一次下载多个语雀库
# https://github.com/gxr404/yuque-dl/issues/86
```

## 批量转换 md 为 pdf

```bash
git clone http://github.com/anjia0532/md2pdf-recursive.git

cd md2pdf-recursive

npm i

node md2pdf-yuque.js --in "D:\download" --out "D:\pdf" --css "./print.css" --concurrency 6 --format A1 --margin 14

# or

npm run md2pdf -- --in "D:\download" --out "D:\pdf" --css "./print.css" --concurrency 6 --format A1 --margin 14

```
