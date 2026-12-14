#!/usr/bin/env node
/**
 * U5 表面规则 lint：border 表结构，shadow 表浮起，ring 表选中；三者不叠用，
 * 同一元素最多两种机制（见 tokens.css 的「阴影三档 / 表面规则」注释）。
 *
 * 检查 styles/*.css 中每条规则块：
 *   border 类声明  +  box-shadow（非 inset）  +  ring（box-shadow inset / outline）
 * 同一块里同时出现三种机制即报错。
 *
 * 用法：pnpm lint:surface
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const stylesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'styles')

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length
}

/** 取最内层规则块（不含嵌套 { }），保留偏移用于报行号。 */
function* leafBlocks(css) {
  const re = /([^{}]+)\{([^{}]*)\}/g
  let match
  while ((match = re.exec(css))) {
    const selectors = match[1].trim()
    if (!selectors || selectors.startsWith('@')) continue
    yield { selectors, body: match[2], index: match.index }
  }
}

const violations = []
for (const file of readdirSync(stylesDir).filter(name => name.endsWith('.css'))) {
  const raw = readFileSync(join(stylesDir, file), 'utf8')
  const css = stripComments(raw)
  for (const { selectors, body, index } of leafBlocks(css)) {
    const decls = body.split(';')
    let hasBorder = false
    let hasShadow = false
    let hasRing = false
    for (const decl of decls) {
      const colon = decl.indexOf(':')
      if (colon < 0) continue
      const prop = decl.slice(0, colon).trim().toLowerCase()
      const value = decl.slice(colon + 1).trim().toLowerCase()
      if (prop === 'border' || prop.startsWith('border-')) {
        if (!['border-radius', 'border-collapse', 'border-spacing'].includes(prop)) hasBorder = true
      }
      if (prop === 'box-shadow') {
        if (value.includes('inset')) hasRing = true
        // 同时含普通投影与 inset ring 时两种都算
        if (value.replace(/inset\s+[^,]+/g, '').trim() && !/^0\s+0\s+0\s+[^,]+$/.test(value)) {
          hasShadow = true
        }
      }
      if (prop === 'outline' || prop.startsWith('outline-')) {
        if (value !== 'none' && value !== '0') hasRing = true
      }
    }
    const mechanisms = [hasBorder && 'border', hasShadow && 'shadow', hasRing && 'ring'].filter(Boolean)
    if (mechanisms.length >= 3) {
      violations.push(`${file}:${lineOf(css, index)}  ${selectors.replace(/\s+/g, ' ')}  → ${mechanisms.join(' + ')}`)
    }
  }
}

if (violations.length) {
  console.error('U5 表面规则违规（border / shadow / ring 三叠）：')
  for (const line of violations) console.error('  ' + line)
  process.exit(1)
}
console.log('U5 表面规则通过：未发现 border + shadow + ring 三叠。')
