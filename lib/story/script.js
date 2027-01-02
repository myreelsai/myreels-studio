const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function cnNumber(text) {
  const raw = String(text || '').trim();
  if (/^\d+$/.test(raw)) return Number(raw);
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const char of raw) {
    if (char === '百') {
      section += (digit || 1) * 100;
      digit = 0;
    } else if (char === '十') {
      section += (digit || 1) * 10;
      digit = 0;
    } else if (char in CN_DIGITS) {
      digit = CN_DIGITS[char];
    }
  }
  total = section + digit;
  return total || 0;
}

// 分集标题；“第1集 第2场”“EP01-SC02”是场次号，不算新的一集（“第1集 第一场雪”是集名，算）。
const HEADER = /^\s*(?:#{1,6}\s*)?(?:第\s*([0-9一二三四五六七八九十百零两]+)\s*集(?!\s*[-—·:：]?\s*第\s*[0-9一二三四五六七八九十百零两]+\s*场(?![\p{L}\p{N}]))|EP(?:ISODE)?\s*(\d+)(?!\d|\s*-\s*SC))\s*[:：、.\-—]?\s*(.*)$/imu;
const SCENE = /^\s*(?:#{1,6}\s*)?(?:第\s*([0-9一二三四五六七八九十百零两]+)\s*集\s*[-—·:：]?\s*第\s*[0-9一二三四五六七八九十百零两]+\s*场(?![\p{L}\p{N}])|EP(?:ISODE)?\s*(\d+)\s*-\s*SC)/iu;

export function splitEpisodes(text) {
  const source = String(text || '');
  if (!source.trim()) return [];
  const lines = source.split(/\r?\n/);
  const parts = [];
  let current = null;
  // 第一个分集标题之前的剧名、说明并入后面那一集，不单独算一集。
  const start = (episodeNo, title) => {
    const intro = parts.length === 1 && parts[0].intro ? parts.pop().lines : [];
    current = { episodeNo, title, lines: intro };
    parts.push(current);
  };
  for (const line of lines) {
    const match = line.match(HEADER);
    if (match) {
      const no = Number(match[2]) || cnNumber(match[1]) || parts.filter((part) => !part.intro).length + 1;
      start(no, String(match[3] || '').trim());
      continue;
    }
    // 剧本可能没有单独的集标题，只在场次行里写集号：集号变了就是下一集。
    const scene = line.match(SCENE);
    const sceneNo = scene ? Number(scene[2]) || cnNumber(scene[1]) : 0;
    if (sceneNo && (current?.intro || sceneNo !== current?.episodeNo)) start(sceneNo, '');
    if (current) current.lines.push(line);
    else {
      current = { episodeNo: 1, title: '', lines: [], intro: true };
      parts.push(current);
      current.lines.push(line);
    }
  }
  return parts
    .map((part) => {
      const body = part.lines.join('\n').trim();
      return {
        episodeNo: part.episodeNo,
        title: part.title,
        script: body,
        chars: body.length,
        preview: body.slice(0, 80),
      };
    })
    .filter((part) => part.script.length > 0);
}
