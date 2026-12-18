(() => {
  "use strict";

  function edges(before, after) {
    let start = 0;
    while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
    let end = 0;
    while (end < Math.min(before.length, after.length) - start &&
      before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
    return [start, end];
  }

  function changedRanges(before, after, budget) {
    const oldChars = Array.from(before), newChars = Array.from(after);
    const [start, end] = edges(oldChars, newChars);
    const oldMiddle = oldChars.slice(start, oldChars.length - end);
    const newMiddle = newChars.slice(start, newChars.length - end);
    const width = newMiddle.length + 1;
    const cells = (oldMiddle.length + 1) * width;
    const oldRanges = [], newRanges = [];
    let oldOffset = oldChars.slice(0, start).join("").length;
    let newOffset = oldOffset;
    let shared = start + end;
    function mark(ranges, offset, length) {
      const last = ranges.at(-1);
      if (last?.[1] === offset) last[1] += length;
      else if (length) ranges.push([offset, offset + length]);
    }
    if (!oldMiddle.length || !newMiddle.length || cells > 32000 || cells > budget.remaining) {
      mark(oldRanges, oldOffset, oldMiddle.join("").length);
      mark(newRanges, newOffset, newMiddle.join("").length);
    } else {
      budget.remaining -= cells;
      const scores = new Uint16Array(cells);
      for (let i = oldMiddle.length - 1; i >= 0; i--) {
        for (let j = newMiddle.length - 1; j >= 0; j--) {
          const cell = i * width + j;
          scores[cell] = oldMiddle[i] === newMiddle[j]
            ? 1 + scores[cell + width + 1]
            : Math.max(scores[cell + width], scores[cell + 1]);
        }
      }
      let i = 0, j = 0;
      while (i < oldMiddle.length || j < newMiddle.length) {
        if (i < oldMiddle.length && j < newMiddle.length && oldMiddle[i] === newMiddle[j]) {
          oldOffset += oldMiddle[i++].length;
          newOffset += newMiddle[j++].length;
          shared++;
        } else if (j === newMiddle.length ||
          (i < oldMiddle.length && scores[(i + 1) * width + j] >= scores[i * width + j + 1])) {
          const length = oldMiddle[i++].length;
          mark(oldRanges, oldOffset, length);
          oldOffset += length;
        } else {
          const length = newMiddle[j++].length;
          mark(newRanges, newOffset, length);
          newOffset += length;
        }
      }
    }
    return { oldRanges, newRanges, similarity: 2 * shared / (oldChars.length + newChars.length || 1) };
  }

  function align(removed, added) {
    if (removed.length === added.length || removed.length * added.length > 256)
      return Array.from({ length: Math.max(removed.length, added.length) }, (_, i) => [removed[i], added[i]]);

    // Align small uneven blocks so inserting a line doesn't offset every pair below it.
    const width = added.length + 1;
    const scores = new Float64Array((removed.length + 1) * width);
    const similarities = [];
    for (let i = removed.length - 1; i >= 0; i--) {
      similarities[i] = [];
      for (let j = added.length - 1; j >= 0; j--) {
        const before = removed[i].raw.slice(1), after = added[j].raw.slice(1);
        const [prefix, suffix] = edges(before, after);
        const score = 2 * (prefix + suffix) / (before.length + after.length || 1);
        similarities[i][j] = score >= 0.35 ? score : 0;
        const cell = i * width + j;
        scores[cell] = Math.max(scores[cell + width], scores[cell + 1],
          similarities[i][j] + scores[cell + width + 1]);
      }
    }
    const rows = [];
    let i = 0, j = 0;
    while (i < removed.length || j < added.length) {
      const cell = i * width + j;
      if (similarities[i]?.[j] && scores[cell] === similarities[i][j] + scores[cell + width + 1]) {
        rows.push([removed[i++], added[j++]]);
      } else if (j === added.length || (i < removed.length && scores[cell + width] >= scores[cell + 1])) {
        rows.push([removed[i++], undefined]);
      } else {
        rows.push([undefined, added[j++]]);
      }
    }
    return rows;
  }

  function prepare(lines) {
    const ranges = new Map();
    const blocks = new Map();
    const budget = { remaining: 1000000 };
    for (let index = 0; index < lines.length;) {
      if (lines[index].kind !== "del") {
        index++;
        continue;
      }
      const start = index, removed = [], added = [];
      while (lines[index]?.kind === "del") removed.push(lines[index++]);
      // Git can place its no-newline marker between the before and after rows.
      const markers = [];
      while (lines[index]?.raw.startsWith("\\ No newline")) markers.push(lines[index++]);
      while (lines[index]?.kind === "add") added.push(lines[index++]);
      if (!added.length) continue;
      const rows = align(removed, added);
      blocks.set(lines[start], { rows, markers, next: index });
      for (const [before, after] of rows) {
        if (!before || !after) continue;
        const change = changedRanges(before.raw.slice(1), after.raw.slice(1), budget);
        if (change.similarity >= 0.35 || before.raw.length === 1 || after.raw.length === 1) {
          if (change.oldRanges.length) ranges.set(before, change.oldRanges);
          if (change.newRanges.length) ranges.set(after, change.newRanges);
        } else {
          ranges.set(before, [[0, before.raw.length - 1]]);
          ranges.set(after, [[0, after.raw.length - 1]]);
        }
      }
    }
    return { ranges, blocks };
  }

  function painter(raw, ranges, kind, escape, prefixLength) {
    if (!ranges?.length) return (start, end) => escape(raw.slice(start, end));
    let index = 0;
    return (start, end) => {
      let result = "";
      while (index < ranges.length && ranges[index][0] + prefixLength < end) {
        const [from, to] = ranges[index];
        const first = Math.max(start, from + prefixLength);
        const last = Math.min(end, to + prefixLength);
        if (first < last) {
          result += escape(raw.slice(start, first));
          result += `<mark class="inline-diff-${kind}">${escape(raw.slice(first, last))}</mark>`;
          start = last;
        }
        if (to + prefixLength > end) break;
        index++;
      }
      return result + escape(raw.slice(start, end));
    };
  }

  window.gitdeskInlineDiff = { prepare, painter };
})();
