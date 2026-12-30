import React from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { InteractionPrompt, PlayerStats, Landmark } from '../types';
import { LucideIcon, User, Star, Navigation, Wallet, Utensils, Droplets, Zap, Map as MapIcon } from 'lucide-react';

interface GameUIProps {
  stats: PlayerStats;
  interaction: InteractionPrompt | null;
  language: 'ar' | 'en';
  landmarks: Landmark[];
  playerPos: { x: number; z: number; rotation: number };
  weather?: string;
  wantedLevel?: number;
}

export const GameUI: React.FC<GameUIProps> = ({ stats, interaction, language, landmarks, playerPos, weather, wantedLevel }) => {
  const [showMap, setShowMap] = React.useState(false);

  const formatMoney = (val: number) => {
    return new Intl.NumberFormat(language === 'ar' ? 'ar-YE' : 'en-US').format(val);
  };

  return (
    <div className="absolute inset-0 pointer-events-none z-30 flex flex-col p-3 sm:p-5 select-none font-sans">
      {/* Top Bar: Stats */}
      <div className="flex justify-between items-start gap-2 w-full">
        <div className="flex flex-col gap-1.5 sm:gap-2.5">
          <StatBar 
            icon={Utensils} 
            value={stats.hunger} 
            color="bg-orange-500" 
            label={language === 'ar' ? 'الجوع' : 'Hunger'} 
          />
          <StatBar 
            icon={Droplets} 
            value={stats.thirst} 
            color="bg-blue-500" 
            label={language === 'ar' ? 'العطش' : 'Thirst'} 
          />
          <StatBar 
            icon={Zap} 
            value={stats.energy} 
            color="bg-yellow-400" 
            label={language === 'ar' ? 'الطاقة' : 'Energy'} 
          />

          {/* Weather & Wanted Level (v2.0) */}
          <div className="flex gap-2 mt-2">
            {weather && (
              <div className="bg-[#0a0c10]/85 px-3 py-1 rounded-full border border-white/10 flex items-center gap-2">
                <span className="text-[10px] text-white/45 uppercase tracking-widest">{language === 'ar' ? 'الطقس' : 'Weather'}</span>
                <span className="text-xs text-white font-bold capitalize">{weather}</span>
              </div>
            )}
            {(wantedLevel ?? 0) > 0 && (
              <div className="bg-red-600/90 px-3 py-1 rounded-full border border-red-400/60 flex items-center gap-2">
                 <span className="text-[10px] text-white font-black tracking-widest">WANTED</span>
                 <div className="flex gap-0.5">
                    {[...Array(5)].map((_, i) => (
                        <Star key={i} size={8} fill={i < (wantedLevel ?? 0) ? "white" : "none"} className="text-white" />
                    ))}
                 </div>
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-col items-end gap-1.5 sm:gap-2">
            <div className="bg-[#0a0c10]/85 px-3 py-1.5 sm:px-5 sm:py-2.5 rounded-xl sm:rounded-2xl border border-white/10 flex items-center gap-2 sm:gap-3.5 shadow-2xl">
                <div className="text-right">
                    <p className="text-white/50 text-[9px] sm:text-[10px] uppercase tracking-widest hidden sm:block">
                        {language === 'ar' ? 'الرصيد الحالي' : 'CURRENT BALANCE'}
                    </p>
                    <p className="text-sm sm:text-xl font-bold text-emerald-400 font-mono tabular-nums">
                        {formatMoney(stats.money)} <span className="text-[10px] sm:text-xs">{language === 'ar' ? 'ر.ي' : 'YER'}</span>
                    </p>
                </div>
                <div className="bg-emerald-500/15 p-1.5 sm:p-2 rounded-lg sm:rounded-xl border border-emerald-500/30 hidden sm:block">
                    <Star className="text-emerald-400 w-5 h-5" />
                </div>
            </div>

            <div className="bg-[#0a0c10]/80 px-3.5 py-1 rounded-full border border-white/10 flex items-center gap-2">
                <span className="text-[10px] text-white/45 uppercase tracking-tighter">Reputation</span>
                <div className="flex gap-1">
                    {[...Array(5)].map((_, i) => (
                        <Star 
                            key={i} 
                            size={10} 
                            fill={i < Math.ceil((stats.reputation + 100) / 40) ? "#fbbf24" : "none"}
                            className={i < Math.ceil((stats.reputation + 100) / 40) ? "text-amber-400" : "text-white/20"}
                        />
                    ))}
                </div>
            </div>
        </div>
      </div>

      {/* Center: Interaction Prompt */}
      <div className="flex-1 flex items-center justify-center">
        <AnimatePresence>
            {interaction && (
                <motion.div
                    initial={{ opacity: 0, scale: 0.94, y: 16 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.94, y: 16 }}
                    className="bg-[#0a0c10]/90 px-7 py-3.5 rounded-2xl border border-amber-500/35 shadow-2xl flex items-center gap-5"
                >
                    <div className="w-10 h-10 bg-amber-500 text-black rounded-xl flex items-center justify-center font-extrabold text-lg shadow-lg">
                        E
                    </div>
                    <div>
                        <p className="text-amber-400/75 text-[10px] uppercase tracking-[0.2em] mb-0.5 font-mono">
                            {language === 'ar' ? 'تفاعل' : 'INTERACT'}
                        </p>
                        <p className="text-white text-lg font-semibold tracking-tight">
                            {language === 'ar' ? interaction.labelAr : interaction.label}
                        </p>
                    </div>
                </motion.div>
            )}
        </AnimatePresence>
      </div>

      {/* Bottom Bar: Map Button */}
      <div className="flex justify-start items-end w-full">
        <div className="pointer-events-auto">
            <button 
                onClick={() => setShowMap(!showMap)}
                className="bg-[#0a0c10]/85 hover:bg-[#141821] p-3.5 rounded-2xl border border-white/15 transition-all active:scale-95 group cursor-pointer"
                title={language === 'ar' ? 'خريطة تعز' : 'World Map'}
            >
                <MapIcon className="w-5 h-5 text-white group-hover:text-amber-400 transition-colors" />
            </button>
        </div>
      </div>

      {/* Map Modal */}
      <AnimatePresence>
        {showMap && (
            <motion.div
                initial={{ opacity: 0, scale: 1.04 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 1.04 }}
                className="fixed inset-0 bg-[#07080c]/95 p-10 pointer-events-auto flex flex-col z-[75]"
            >
                <div className="flex justify-between items-center mb-6">
                    <div>
                        <h2 className="text-3xl font-bold text-white tracking-tight">
                            {language === 'ar' ? 'خريطة تعز' : 'WORLD MAP: TAIZ'}
                        </h2>
                        <p className="text-white/45 text-xs">Al-Tahrir & Al-Mudhaffar GIS Region</p>
                    </div>
                    <button 
                        onClick={() => setShowMap(false)}
                        className="bg-white/10 hover:bg-white/20 px-5 py-2 rounded-xl text-white transition-colors cursor-pointer"
                    >
                        {language === 'ar' ? 'إغلاق' : 'Close'}
                    </button>
                </div>

                <div className="flex-1 bg-white/5 rounded-3xl border border-white/10 relative overflow-hidden">
                    {/* Grid Background */}
                    <div className="absolute inset-0 opacity-10" style={{ backgroundImage: 'radial-gradient(circle, white 1px, transparent 1px)', backgroundSize: '40px 40px' }} />
                    
                    {/* Map Content */}
                    <div className="absolute inset-0 flex items-center justify-center">
                        <div className="relative w-[800px] h-[800px]">
                            {/* Landmarks */}
                            {landmarks.map(lm => (
                                <div 
                                    key={lm.id}
                                    className="absolute transition-transform hover:scale-110 cursor-help group"
                                    style={{ 
                                        left: `${(lm.position.x / 500) * 400 + 400}px`,
                                        top: `${(lm.position.z / 500) * 400 + 400}px`
                                    }}
                                >
                                    <div className="bg-blue-500 w-3 h-3 rounded-full border-2 border-white shadow-[0_0_12px_rgba(59,130,246,0.5)]" />
                                    <div className="absolute top-full left-1/2 -translate-x-1/2 mt-2 bg-[#0a0c10]/95 px-3 py-1.5 rounded-lg border border-white/15 whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity">
                                        <p className="text-white text-xs font-bold">{language === 'ar' ? lm.nameAr : lm.name}</p>
                                        <p className="text-white/40 text-[8px] uppercase">{lm.type}</p>
                                    </div>
                                </div>
                            ))}

                            {/* Player Marker */}
                            <motion.div 
                                className="absolute z-10"
                                style={{ 
                                    left: `${(playerPos.x / 500) * 400 + 400}px`,
                                    top: `${(playerPos.z / 500) * 400 + 400}px`
                                }}
                            >
                                <div className="relative">
                                    <Navigation 
                                        className="text-emerald-400 w-6 h-6 shadow-2xl" 
                                        style={{ transform: `rotate(${playerPos.rotation}rad)` }}
                                    />
                                </div>
                            </motion.div>
                        </div>
                    </div>
                </div>
            </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

const StatBar: React.FC<{ icon: LucideIcon, value: number, color: string, label: string }> = ({ icon: Icon, value, color, label }) => (
    <div className="flex items-center gap-2">
        <div className="w-7 h-7 sm:w-8 sm:h-8 bg-[#0a0c10]/85 rounded-lg sm:rounded-xl border border-white/10 flex items-center justify-center shrink-0">
            <Icon className="text-white/70 w-3.5 h-3.5 sm:w-4 sm:h-4" />
        </div>
        <div className="w-24 sm:w-40 h-1.5 sm:h-2 bg-[#0a0c10]/80 rounded-full border border-white/10 overflow-hidden">
            <motion.div 
                className={`h-full ${color}`}
                initial={{ width: 0 }}
                animate={{ width: `${value}%` }}
                transition={{ duration: 0.4 }}
            />
        </div>
        <span className="text-[10px] text-white/90 drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)] font-semibold uppercase tracking-wider font-mono w-12 hidden sm:inline">{label}</span>
    </div>
);
