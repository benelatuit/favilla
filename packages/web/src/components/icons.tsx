import { useId, type ReactNode, type SVGProps } from 'react';
import { GLYPHS, LINE, strokes, type Glyph, type GlyphName } from './glyphs';

/**
 * The app's own icons (glyphs.ts), regular unless a state calls for another weight: `bold` for a mark that has to
 * hold beside small type, `fill` for a state that must read at a glance (the body solid, its marks cut out of it),
 * `duotone` for a body washed in its own ink. The line grows with the icon, as type does.
 */
export type IconWeight = 'regular' | 'bold' | 'fill' | 'duotone';

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'ref'> {
  size?: number | string;
  weight?: IconWeight;
  color?: string;
  /** Drawn the other way round: the side panel's button is the sidebar's, facing right. */
  mirrored?: boolean;
}

export type Icon = (props: IconProps) => ReactNode;

const PEN = { fill: 'none', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
/** A mask covers the grid and the half of a line that can stand past its edge. */
const BOX = { maskUnits: 'userSpaceOnUse', x: -32, y: -32, width: 320, height: 320 } as const;
const PAPER = <rect x={-32} y={-32} width={320} height={320} fill="#fff" />;

/** Whether a glyph cuts something out of itself in a weight, which takes masks with ids of their own. */
const cuts = (g: Glyph, weight: IconWeight) => !!g.s || (weight === 'fill' && !!g.o && !!(g.m || g.fi));

function draw(g: Glyph, weight: IconWeight, id: string): ReactNode {
  const width = weight === 'bold' ? LINE.bold : LINE.regular;
  let body: ReactNode;
  if (weight === 'fill' && g.o) {
    // The body solid to the outer edge of its line, its marks and sparks cut out of it; the other lines stay lines.
    const cut = g.m || g.fi ? `${id}k` : undefined;
    body = (
      <>
        {cut && (
          <mask id={cut} {...BOX}>
            {PAPER}
            {g.m && <path d={g.m} {...PEN} stroke="#000" strokeWidth={LINE.regular} />}
            {g.fi && <path d={g.fi} fill="#000" />}
          </mask>
        )}
        <path d={g.o} stroke="currentColor" strokeWidth={LINE.regular} strokeLinejoin="round" mask={cut && `url(#${cut})`} />
        {g.x && <path d={g.x} {...PEN} strokeWidth={LINE.regular} />}
        {g.f && <path d={g.f} />}
      </>
    );
  } else {
    const { lines, sparks } = strokes(g, weight === 'bold');
    body = (
      <>
        {weight === 'duotone' && g.o && <path d={g.o} opacity={0.2} />}
        {lines && <path d={lines} {...PEN} strokeWidth={width} />}
        {sparks && <path d={sparks} />}
      </>
    );
  }
  if (!g.s) return body;
  // The slash cuts a gap wider than itself through the rest and is drawn in it.
  const gap = `${id}c`;
  return (
    <>
      <mask id={gap} {...BOX}>
        {PAPER}
        <path d={g.s} {...PEN} stroke="#000" strokeWidth={width + 24} />
      </mask>
      <g mask={`url(#${gap})`}>{body}</g>
      <path d={g.s} {...PEN} strokeWidth={weight === 'fill' ? LINE.regular : width} />
    </>
  );
}

/** A drawing that cuts itself, its masks named for this instance alone. */
function Cut({ g, weight }: { g: Glyph; weight: IconWeight }) {
  return draw(g, weight, `i${useId().replace(/[^\w-]/g, '')}`);
}

function make(name: GlyphName): Icon {
  const glyph: Glyph = GLYPHS[name];
  // A weight that cuts nothing is drawn once and shared by every instance: React finds the same elements each time.
  const drawn: Partial<Record<IconWeight, ReactNode>> = {};
  function GlyphIcon({ size = '1em', weight = 'regular', color, mirrored, ...rest }: IconProps) {
    const kids = cuts(glyph, weight) ? <Cut g={glyph} weight={weight} /> : (drawn[weight] ??= draw(glyph, weight, ''));
    return (
      <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 256 256" fill="currentColor" color={color} transform={mirrored ? 'scale(-1 1)' : undefined} {...rest}>
        {kids}
      </svg>
    );
  }
  GlyphIcon.displayName = name;
  return GlyphIcon;
}

export const ArrowCircleUp = make('ArrowCircleUp');
export const ArrowCounterClockwise = make('ArrowCounterClockwise');
export const ArrowDown = make('ArrowDown');
export const ArrowLeft = make('ArrowLeft');
export const ArrowSquareOut = make('ArrowSquareOut');
export const ArrowUUpLeft = make('ArrowUUpLeft');
export const ArrowUp = make('ArrowUp');
export const ArrowsClockwise = make('ArrowsClockwise');
export const ArrowsInLineHorizontal = make('ArrowsInLineHorizontal');
export const ArrowsInLineVertical = make('ArrowsInLineVertical');
export const ArrowsOutLineHorizontal = make('ArrowsOutLineHorizontal');
export const Binoculars = make('Binoculars');
export const Browser = make('Browser');
export const Camera = make('Camera');
export const CaretDown = make('CaretDown');
export const CaretLeft = make('CaretLeft');
export const CaretRight = make('CaretRight');
export const CaretUp = make('CaretUp');
export const CaretUpDown = make('CaretUpDown');
export const ChartBar = make('ChartBar');
export const ChatCenteredText = make('ChatCenteredText');
export const Check = make('Check');
export const CheckCircle = make('CheckCircle');
export const Circle = make('Circle');
export const ClipboardText = make('ClipboardText');
export const ClockCountdown = make('ClockCountdown');
export const Compass = make('Compass');
export const Copy = make('Copy');
export const CornersIn = make('CornersIn');
export const CornersOut = make('CornersOut');
export const Cpu = make('Cpu');
export const Crosshair = make('Crosshair');
export const DeviceMobile = make('DeviceMobile');
export const DotsThree = make('DotsThree');
export const EnvelopeSimple = make('EnvelopeSimple');
export const Eye = make('Eye');
export const FileAudio = make('FileAudio');
export const FileBlank = make('FileBlank');
export const FileCode = make('FileCode');
export const FileImage = make('FileImage');
export const FilePlus = make('FilePlus');
export const FileText = make('FileText');
export const FileVideo = make('FileVideo');
export const Files = make('Files');
export const FolderOpen = make('FolderOpen');
export const FolderPlus = make('FolderPlus');
export const FolderSimple = make('FolderSimple');
export const GaugeIcon = make('GaugeIcon');
export const GearSix = make('GearSix');
export const GitBranch = make('GitBranch');
export const GitDiff = make('GitDiff');
export const Globe = make('Globe');
export const Hammer = make('Hammer');
export const HardDrives = make('HardDrives');
export const House = make('House');
export const ImageIcon = make('ImageIcon');
export const Info = make('Info');
export const Key = make('Key');
export const Lightbulb = make('Lightbulb');
export const ListChecks = make('ListChecks');
export const ListNumbers = make('ListNumbers');
export const MagnifyingGlass = make('MagnifyingGlass');
export const MagnifyingGlassMinus = make('MagnifyingGlassMinus');
export const MagnifyingGlassPlus = make('MagnifyingGlassPlus');
export const Moon = make('Moon');
export const NotePencil = make('NotePencil');
export const PaintBrush = make('PaintBrush');
export const PaperPlaneTilt = make('PaperPlaneTilt');
export const Paperclip = make('Paperclip');
export const Pause = make('Pause');
export const PencilSimple = make('PencilSimple');
export const PencilSimpleLine = make('PencilSimpleLine');
export const Play = make('Play');
export const Plug = make('Plug');
export const Plus = make('Plus');
export const Pulse = make('Pulse');
export const PushPin = make('PushPin');
export const PushPinSlash = make('PushPinSlash');
export const Question = make('Question');
export const Ruler = make('Ruler');
export const Save = make('Save');
export const Scissors = make('Scissors');
export const SealCheck = make('SealCheck');
export const SelectionAll = make('SelectionAll');
export const ShieldCheck = make('ShieldCheck');
export const ShieldSlash = make('ShieldSlash');
export const ShieldWarning = make('ShieldWarning');
export const SidebarSimple = make('SidebarSimple');
export const SignIn = make('SignIn');
export const SignOut = make('SignOut');
export const SlidersHorizontal = make('SlidersHorizontal');
export const SpeakerHigh = make('SpeakerHigh');
export const SpeakerX = make('SpeakerX');
export const Stack = make('Stack');
export const Star = make('Star');
export const Stop = make('Stop');
export const Sun = make('Sun');
export const TerminalWindow = make('TerminalWindow');
export const Translate = make('Translate');
export const Trash = make('Trash');
export const TreeStructure = make('TreeStructure');
export const UserCircle = make('UserCircle');
export const Warning = make('Warning');
export const WarningCircle = make('WarningCircle');
export const WarningOctagon = make('WarningOctagon');
export const Wrench = make('Wrench');
export const X = make('X');
