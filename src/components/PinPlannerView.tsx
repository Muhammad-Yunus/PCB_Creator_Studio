import React, { useState } from 'react';
import { Lock, Search, Unlock } from 'lucide-react';
import type { PinAssignmentIR } from '../../shared/types.ts';

interface PinPlannerViewProps {
  pins: PinAssignmentIR[];
  targetMcu: string;
  onTogglePinLock: (pinNum: number, nextLocked: boolean) => void;
}

const TYPE_OPTIONS = ['All', 'SPI', 'UART', 'I2C', 'CAN', 'SWD', 'Clock', 'GPIO', 'Power', 'Control', 'NC'] as const;

export const PinPlannerView: React.FC<PinPlannerViewProps> = ({
  pins,
  targetMcu,
  onTogglePinLock,
}) => {
  const [filterType, setFilterType] = useState<string>('All');
  const [search, setSearch] = useState('');
  const [selectedPin, setSelectedPin] = useState<number>(15);

  const filtered = pins.filter((p) => {
    const matchType = filterType === 'All' || p.type === filterType;
    const q = search.trim().toLowerCase();
    const matchSearch =
      !q ||
      p.name.toLowerCase().includes(q) ||
      p.signal.toLowerCase().includes(q) ||
      p.netclass.toLowerCase().includes(q) ||
      String(p.pin) === q;
    return matchType && matchSearch;
  });

  const pinColor = (type: PinAssignmentIR['type']) => {
    switch (type) {
      case 'SPI': return '#2563EB';
      case 'UART': return '#059669';
      case 'I2C': return '#0284C7';
      case 'CAN': return '#B45309';
      case 'SWD': return '#334155';
      case 'Clock': return '#D97706';
      case 'Power': return '#DC2626';
      case 'GPIO': return '#7C3AED';
      case 'USB': return '#0EA5E9';
      case 'Control': return '#64748B';
      default: return '#CBD5E1';
    }
  };

  return (
    <div className="flex h-full w-full overflow-hidden bg-white">
      <div className="w-[410px] shrink-0 border-r border-slate-200 dot-grid-canvas flex flex-col items-center justify-center p-6">
        <div className="text-[13px] font-semibold text-slate-900 mb-1">{targetMcu}</div>
        <div className="text-[11px] text-slate-500 mb-4">
          Derived live from compiled DSL netlist · Locks persist in SQLite
        </div>

        <svg viewBox="0 0 320 320" className="w-full max-w-[320px] h-auto">
          <rect x="64" y="64" width="192" height="192" fill="#1E293B" stroke="#0F172A" strokeWidth="2" />
          <circle cx="84" cy="84" r="5" fill="#94A3B8" />
          <text x="160" y="152" textAnchor="middle" fill="#FFFFFF" fontSize="13" fontWeight="700" fontFamily="JetBrains Mono, monospace">
            STM32F103
          </text>
          <text x="160" y="170" textAnchor="middle" fill="#94A3B8" fontSize="10" fontFamily="JetBrains Mono, monospace">
            {pins.filter((p) => p.signal !== 'UNASSIGNED').length} / {pins.length} used
          </text>

          {pins.slice(0, 12).map((p, i) => {
            const y = 74 + i * 15;
            return (
              <g key={p.pin} onClick={() => setSelectedPin(p.pin)} className="cursor-pointer">
                <rect x="44" y={y - 4.5} width="20" height="9" fill={selectedPin === p.pin ? '#0F172A' : pinColor(p.type)} />
                <text x="38" y={y + 3} textAnchor="end" fontSize="7.5" fill="#334155" fontFamily="JetBrains Mono, monospace">
                  {p.pin} {p.name}
                </text>
              </g>
            );
          })}
          {pins.slice(12, 24).map((p, i) => {
            const x = 74 + i * 15;
            return (
              <g key={p.pin} onClick={() => setSelectedPin(p.pin)} className="cursor-pointer">
                <rect x={x - 4.5} y="256" width="9" height="20" fill={selectedPin === p.pin ? '#0F172A' : pinColor(p.type)} />
                <text x={x} y="284" fontSize="7" fill="#334155" fontFamily="JetBrains Mono, monospace" transform={`rotate(90, ${x}, 284)`}>
                  {p.pin} {p.name}
                </text>
              </g>
            );
          })}
          {pins.slice(24, 36).map((p, i) => {
            const y = 239 - i * 15;
            return (
              <g key={p.pin} onClick={() => setSelectedPin(p.pin)} className="cursor-pointer">
                <rect x="256" y={y - 4.5} width="20" height="9" fill={selectedPin === p.pin ? '#0F172A' : pinColor(p.type)} />
                <text x="282" y={y + 3} textAnchor="start" fontSize="7.5" fill="#334155" fontFamily="JetBrains Mono, monospace">
                  {p.name} {p.pin}
                </text>
              </g>
            );
          })}
          {pins.slice(36, 48).map((p, i) => {
            const x = 239 - i * 15;
            return (
              <g key={p.pin} onClick={() => setSelectedPin(p.pin)} className="cursor-pointer">
                <rect x={x - 4.5} y="44" width="9" height="20" fill={selectedPin === p.pin ? '#0F172A' : pinColor(p.type)} />
                <text x={x} y="36" textAnchor="end" fontSize="7" fill="#334155" fontFamily="JetBrains Mono, monospace" transform={`rotate(90, ${x}, 36)`}>
                  {p.pin} {p.name}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        <div className="h-11 shrink-0 px-4 border-b border-slate-200 flex items-center justify-between gap-3 bg-white">
          <div className="flex items-center gap-1 overflow-x-auto">
            {TYPE_OPTIONS.map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setFilterType(t)}
                className={`h-7 px-2 text-[11px] font-medium border whitespace-nowrap shrink-0 ${
                  filterType === t ? 'bg-slate-900 text-white border-slate-900' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {t}
              </button>
            ))}
          </div>

          <div className="relative w-48 shrink-0">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter pin or net..."
              className="w-full h-7 pl-7 pr-2 border border-slate-200 bg-slate-50 focus:bg-white focus:border-blue-500 focus:outline-none text-[11px]"
            />
          </div>
        </div>

        <div className="flex-1 overflow-auto eda-scroll">
          <table className="w-full text-left border-collapse text-[12px]">
            <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-600 text-[11px]">
              <tr>
                <th className="py-2 px-3 font-semibold w-12">Pin</th>
                <th className="py-2 px-3 font-semibold">Pad</th>
                <th className="py-2 px-3 font-semibold">IR Signal</th>
                <th className="py-2 px-3 font-semibold">Module</th>
                <th className="py-2 px-3 font-semibold">Netclass</th>
                <th className="py-2 px-3 font-semibold">Constraint</th>
                <th className="py-2 px-3 font-semibold w-16 text-center">Lock</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.map((p) => (
                <tr
                  key={p.pin}
                  onClick={() => setSelectedPin(p.pin)}
                  className={`cursor-pointer ${selectedPin === p.pin ? 'bg-blue-50/80' : 'hover:bg-slate-50'}`}
                >
                  <td className="py-2 px-3 font-mono text-slate-500 tabular-nums">{p.pin}</td>
                  <td className="py-2 px-3 font-mono font-semibold text-slate-900">{p.name}</td>
                  <td className={`py-2 px-3 font-mono ${p.signal === 'UNASSIGNED' ? 'text-slate-400' : 'text-slate-900'}`}>
                    {p.signal}
                  </td>
                  <td className="py-2 px-3 font-mono text-[11px] text-slate-600">{p.module}</td>
                  <td className="py-2 px-3 font-mono text-[11px] text-slate-700">{p.netclass}</td>
                  <td className="py-2 px-3 text-slate-500">{p.constraint}</td>
                  <td className="py-2 px-3 text-center">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onTogglePinLock(p.pin, !p.locked);
                      }}
                      className="p-1 hover:bg-slate-200/70 inline-flex"
                      title={p.locked ? 'Unlock pin in SQLite' : 'Lock pin in SQLite'}
                    >
                      {p.locked ? <Lock className="w-3.5 h-3.5 text-slate-800" /> : <Unlock className="w-3.5 h-3.5 text-slate-300" />}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
