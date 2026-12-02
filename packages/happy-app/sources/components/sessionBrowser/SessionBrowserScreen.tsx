import { Redirect, useLocalSearchParams } from 'expo-router';

export default function SessionBrowserScreen() {
    const { id } = useLocalSearchParams<{ id: string }>();
    return <Redirect href={'/session/' + encodeURIComponent(id)} />;
}
