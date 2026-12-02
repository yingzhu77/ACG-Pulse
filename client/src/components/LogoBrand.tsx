import brandMark from '../assets/brand-mark.webp';

export function LogoBrand() {
  return (
    <span className="workspace-brand">
      <img className="workspace-brand-mark" src={brandMark} alt="" width="46" height="46" />
      <span>ACG Pulse</span>
    </span>
  );
}
