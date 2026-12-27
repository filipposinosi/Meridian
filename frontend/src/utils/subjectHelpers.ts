// Shared utility functions for subject display

export const getInitials = (id: string): string => {
  const parts = id.replace(/^sub-/, '').split(/[-_]/);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return id.slice(0, 2).toUpperCase();
};

export const getColorClass = (id: string): string => {
  const colors = ['bg-blue', 'bg-green', 'bg-orange', 'bg-purple', 'bg-pink', 'bg-teal', 'bg-indigo', 'bg-rose'];
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = id.charCodeAt(i) + ((hash << 5) - hash);
  }
  return colors[Math.abs(hash) % colors.length];
};
