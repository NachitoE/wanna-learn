-- Fix security advisor: function_search_path_mutable on public.set_updated_at()
alter function public.set_updated_at() set search_path = '';
