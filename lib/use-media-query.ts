import { useEffect, useState } from "react";

export function useMediaQuery(query: string) {
    const [matches, setMatches] = useState<boolean | null>(null);

    useEffect(() => {
        const mq = window.matchMedia(query);
        setMatches(mq.matches);
        const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
        mq.addEventListener("change", onChange);
        return () => mq.removeEventListener("change", onChange);
    }, [query]);

    return matches;
}