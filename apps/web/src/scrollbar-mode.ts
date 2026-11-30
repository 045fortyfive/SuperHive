/**
 * 判断系统用的是常驻滚动条还是悬浮滚动条，写到 <html data-scrollbars="classic|overlay">。
 * base.css 按这个属性分两套：classic（Windows、Linux 和 macOS 设成「始终显示」）自绘细条；
 * overlay（macOS 默认的悬浮滚动条）只用 scrollbar-width/scrollbar-color 调细、换主题色，仍由系统画、不滚动时隐藏。
 */
export function detectScrollbarMode(doc: Document = document): "classic" | "overlay" {
  const probe = doc.createElement("div");
  probe.style.cssText =
    "position:absolute;top:-9999px;width:100px;height:100px;overflow:scroll;visibility:hidden";
  doc.body.appendChild(probe);
  const classic = probe.offsetWidth - probe.clientWidth > 0;
  probe.remove();
  return classic ? "classic" : "overlay";
}

export function applyScrollbarMode(doc: Document = document): void {
  if (!doc.body) return;
  doc.documentElement.dataset.scrollbars = detectScrollbarMode(doc);
}

applyScrollbarMode();
