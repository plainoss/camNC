import { readSvgNumber } from './numeric';
// CSS named colors are fixed data; alpha-bearing and context-dependent paints are
// excluded because invisible geometry must never become imported material.
const namedColors = new Set(
  'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen'.split(
    ' '
  )
);
export function isOpaqueSvgPaint(source: string): boolean {
  if (source === 'none' || namedColors.has(source) || /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/.test(source)) return true;
  const rgb = /^rgb\((.*)\)$/.exec(source);
  if (!rgb) return false;
  const rgbBody = rgb[1];
  if (rgbBody === undefined) return false;
  const comma = rgbBody.includes(','),
    parts = comma ? rgbBody.split(',').map(s => s.trim()) : rgbBody.trim().split(/\s+/);
  if (
    parts.length !== 3 ||
    !parts.every(p => {
      try {
        const token = readSvgNumber(p);
        return Number.isFinite(token.value) && (token.end === p.length || (token.end === p.length - 1 && p[token.end] === '%'));
      } catch {
        return false;
      }
    })
  )
    return false;
  return !comma || parts.every(p => p.endsWith('%') === parts[0]!.endsWith('%'));
}
