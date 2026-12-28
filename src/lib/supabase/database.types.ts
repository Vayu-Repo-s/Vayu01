export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "17.2"
  }
  public: {
    Tables: {
      ad_daily_metrics: {
        Row: {
          action_values: Json | null
          actions: Json | null
          ad_id: number
          add_to_cart: number
          date: string
          impressions: number
          inline_link_clicks: number
          landing_page_views: number
          outbound_clicks: number
          purchase_value: number
          purchases: number
          reach: number
          spend: number
          synced_at: string
          thruplays: number
          video_3s_views: number
          video_p100_views: number
          video_p25_views: number
          video_p50_views: number
          video_p75_views: number
          video_p95_views: number
          video_plays: number
          watch_time_sec_total: number
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          action_values?: Json | null
          actions?: Json | null
          ad_id: number
          add_to_cart?: number
          date: string
          impressions?: number
          inline_link_clicks?: number
          landing_page_views?: number
          outbound_clicks?: number
          purchase_value?: number
          purchases?: number
          reach?: number
          spend?: number
          synced_at?: string
          thruplays?: number
          video_3s_views?: number
          video_p100_views?: number
          video_p25_views?: number
          video_p50_views?: number
          video_p75_views?: number
          video_p95_views?: number
          video_plays?: number
          watch_time_sec_total?: number
          workspace_id: number
        }
        Update: {
          action_values?: Json | null
          actions?: Json | null
          ad_id?: number
          add_to_cart?: number
          date?: string
          impressions?: number
          inline_link_clicks?: number
          landing_page_views?: number
          outbound_clicks?: number
          purchase_value?: number
          purchases?: number
          reach?: number
          spend?: number
          synced_at?: string
          thruplays?: number
          video_3s_views?: number
          video_p100_views?: number
          video_p25_views?: number
          video_p50_views?: number
          video_p75_views?: number
          video_p95_views?: number
          video_plays?: number
          watch_time_sec_total?: number
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "ad_daily_metrics_ad_id_workspace_id_fkey"
            columns: ["ad_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "ads"
            referencedColumns: ["id", "workspace_id"]
          },
        ]
      }
      ad_set_classifications: {
        Row: {
          ad_set_id: number
          ad_set_name: string
          choice_probability: number | null
          classified_at: string
          id: number
          model: string
          noul_score: number | null
          roster_hash: string
          status: string
          suggested_editor_id: number | null
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          ad_set_id: number
          ad_set_name: string
          choice_probability?: number | null
          classified_at?: string
          id?: never
          model: string
          noul_score?: number | null
          roster_hash: string
          status: string
          suggested_editor_id?: number | null
          workspace_id: number
        }
        Update: {
          ad_set_id?: number
          ad_set_name?: string
          choice_probability?: number | null
          classified_at?: string
          id?: never
          model?: string
          noul_score?: number | null
          roster_hash?: string
          status?: string
          suggested_editor_id?: number | null
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "ad_set_classifications_ad_set_id_workspace_id_fkey"
            columns: ["ad_set_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "ad_sets"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "ad_set_classifications_suggested_editor_id_workspace_id_fkey"
            columns: ["suggested_editor_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "editors"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "ad_set_classifications_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      ad_sets: {
        Row: {
          campaign_id: number
          effective_status: string | null
          id: number
          meta_adset_id: string
          meta_created_at: string | null
          name: string
          status: string | null
          synced_at: string
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          campaign_id: number
          effective_status?: string | null
          id?: never
          meta_adset_id: string
          meta_created_at?: string | null
          name: string
          status?: string | null
          synced_at?: string
          workspace_id: number
        }
        Update: {
          campaign_id?: number
          effective_status?: string | null
          id?: never
          meta_adset_id?: string
          meta_created_at?: string | null
          name?: string
          status?: string | null
          synced_at?: string
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "ad_sets_campaign_id_workspace_id_fkey"
            columns: ["campaign_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "campaigns"
            referencedColumns: ["id", "workspace_id"]
          },
        ]
      }
      ads: {
        Row: {
          ad_set_id: number
          campaign_id: number
          conversion_rate_ranking: string | null
          creative_id: string | null
          creative_unit_key: string | null
          effective_status: string | null
          engagement_rate_ranking: string | null
          id: number
          meta_ad_id: string
          meta_created_at: string | null
          name: string
          quality_ranking: string | null
          status: string | null
          synced_at: string
          thumbnail_url: string | null
          video_id: string | null
          video_length_sec: number | null
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          ad_set_id: number
          campaign_id: number
          conversion_rate_ranking?: string | null
          creative_id?: string | null
          creative_unit_key?: never
          effective_status?: string | null
          engagement_rate_ranking?: string | null
          id?: never
          meta_ad_id: string
          meta_created_at?: string | null
          name: string
          quality_ranking?: string | null
          status?: string | null
          synced_at?: string
          thumbnail_url?: string | null
          video_id?: string | null
          video_length_sec?: number | null
          workspace_id: number
        }
        Update: {
          ad_set_id?: number
          campaign_id?: number
          conversion_rate_ranking?: string | null
          creative_id?: string | null
          creative_unit_key?: never
          effective_status?: string | null
          engagement_rate_ranking?: string | null
          id?: never
          meta_ad_id?: string
          meta_created_at?: string | null
          name?: string
          quality_ranking?: string | null
          status?: string | null
          synced_at?: string
          thumbnail_url?: string | null
          video_id?: string | null
          video_length_sec?: number | null
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "ads_ad_set_id_campaign_id_fkey"
            columns: ["ad_set_id", "campaign_id"]
            isOneToOne: false
            referencedRelation: "ad_sets"
            referencedColumns: ["id", "campaign_id"]
          },
          {
            foreignKeyName: "ads_campaign_id_workspace_id_fkey"
            columns: ["campaign_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "campaigns"
            referencedColumns: ["id", "workspace_id"]
          },
        ]
      }
      brief_revisions: {
        Row: {
          brief_id: number
          drive_url: string | null
          feedback: string | null
          id: number
          requested_at: string
          requested_by: string | null
          round_number: number
          submitted_at: string | null
          submitted_by: string | null
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          brief_id: number
          drive_url?: string | null
          feedback?: string | null
          id?: never
          requested_at?: string
          requested_by?: string | null
          round_number: number
          submitted_at?: string | null
          submitted_by?: string | null
          workspace_id: number
        }
        Update: {
          brief_id?: number
          drive_url?: string | null
          feedback?: string | null
          id?: never
          requested_at?: string
          requested_by?: string | null
          round_number?: number
          submitted_at?: string | null
          submitted_by?: string | null
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "brief_revisions_brief_id_workspace_id_fkey"
            columns: ["brief_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "briefs"
            referencedColumns: ["id", "workspace_id"]
          },
        ]
      }
      briefs: {
        Row: {
          accepted_at: string | null
          approved_at: string | null
          assigned_at: string
          brief_url: string | null
          cancelled_at: string | null
          created_at: string
          created_by: string | null
          drive_url: string | null
          due_at: string | null
          editor_id: number
          first_submitted_at: string | null
          id: number
          last_submitted_at: string | null
          last_submitted_by: string | null
          notes: string | null
          product_id: number
          revision_count: number
          role: Database["public"]["Enums"]["editor_role"]
          source: Database["public"]["Enums"]["brief_source"]
          status: Database["public"]["Enums"]["brief_status"]
          title: string
          updated_at: string
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          accepted_at?: string | null
          approved_at?: string | null
          assigned_at?: string
          brief_url?: string | null
          cancelled_at?: string | null
          created_at?: string
          created_by?: string | null
          drive_url?: string | null
          due_at?: string | null
          editor_id: number
          first_submitted_at?: string | null
          id?: never
          last_submitted_at?: string | null
          last_submitted_by?: string | null
          notes?: string | null
          product_id: number
          revision_count?: number
          role: Database["public"]["Enums"]["editor_role"]
          source?: Database["public"]["Enums"]["brief_source"]
          status?: Database["public"]["Enums"]["brief_status"]
          title: string
          updated_at?: string
          workspace_id: number
        }
        Update: {
          accepted_at?: string | null
          approved_at?: string | null
          assigned_at?: string
          brief_url?: string | null
          cancelled_at?: string | null
          created_at?: string
          created_by?: string | null
          drive_url?: string | null
          due_at?: string | null
          editor_id?: number
          first_submitted_at?: string | null
          id?: never
          last_submitted_at?: string | null
          last_submitted_by?: string | null
          notes?: string | null
          product_id?: number
          revision_count?: number
          role?: Database["public"]["Enums"]["editor_role"]
          source?: Database["public"]["Enums"]["brief_source"]
          status?: Database["public"]["Enums"]["brief_status"]
          title?: string
          updated_at?: string
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "briefs_editor_id_workspace_id_fkey"
            columns: ["editor_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "editors"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "briefs_product_id_workspace_id_fkey"
            columns: ["product_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "briefs_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      campaigns: {
        Row: {
          connection_id: number
          effective_status: string | null
          id: number
          meta_campaign_id: string
          meta_created_at: string | null
          name: string
          objective: string | null
          status: string | null
          synced_at: string
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          connection_id: number
          effective_status?: string | null
          id?: never
          meta_campaign_id: string
          meta_created_at?: string | null
          name: string
          objective?: string | null
          status?: string | null
          synced_at?: string
          workspace_id: number
        }
        Update: {
          connection_id?: number
          effective_status?: string | null
          id?: never
          meta_campaign_id?: string
          meta_created_at?: string | null
          name?: string
          objective?: string | null
          status?: string | null
          synced_at?: string
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "campaigns_connection_id_workspace_id_fkey"
            columns: ["connection_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "meta_connections"
            referencedColumns: ["id", "workspace_id"]
          },
        ]
      }
      creative_ad_tags: {
        Row: {
          ad_id: number
          created_at: string
          created_by: string | null
          tag_option_id: number
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          ad_id: number
          created_at?: string
          created_by?: string | null
          tag_option_id: number
          workspace_id: number
        }
        Update: {
          ad_id?: number
          created_at?: string
          created_by?: string | null
          tag_option_id?: number
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "creative_ad_tags_ad_id_workspace_id_fkey"
            columns: ["ad_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "ads"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "creative_ad_tags_tag_option_id_workspace_id_fkey"
            columns: ["tag_option_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "creative_tag_options"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "creative_ad_tags_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      creative_library_cell_values: {
        Row: {
          ad_id: number
          column_id: number
          updated_at: string
          updated_by: string | null
          value: NonNullable<Json>
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          ad_id: number
          column_id: number
          updated_at?: string
          updated_by?: string | null
          value: NonNullable<Json>
          workspace_id: number
        }
        Update: {
          ad_id?: number
          column_id?: number
          updated_at?: string
          updated_by?: string | null
          value?: NonNullable<Json>
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "creative_library_cell_values_ad_id_workspace_id_fkey"
            columns: ["ad_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "ads"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "creative_library_cell_values_column_id_workspace_id_fkey"
            columns: ["column_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "creative_library_columns"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "creative_library_cell_values_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      creative_library_columns: {
        Row: {
          column_type: string
          created_at: string
          created_by: string | null
          id: number
          is_visible: boolean
          name: string
          options: NonNullable<Json>
          position: number
          updated_at: string
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          column_type: string
          created_at?: string
          created_by?: string | null
          id?: never
          is_visible?: boolean
          name: string
          options?: NonNullable<Json>
          position?: number
          updated_at?: string
          workspace_id: number
        }
        Update: {
          column_type?: string
          created_at?: string
          created_by?: string | null
          id?: never
          is_visible?: boolean
          name?: string
          options?: NonNullable<Json>
          position?: number
          updated_at?: string
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "creative_library_columns_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      creative_tag_groups: {
        Row: {
          created_at: string
          created_by: string | null
          id: number
          name: string
          position: number
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          id?: never
          name: string
          position?: number
          workspace_id: number
        }
        Update: {
          created_at?: string
          created_by?: string | null
          id?: never
          name?: string
          position?: number
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "creative_tag_groups_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      creative_tag_options: {
        Row: {
          color: string | null
          created_at: string
          group_id: number
          id: number
          name: string
          position: number
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          color?: string | null
          created_at?: string
          group_id: number
          id?: never
          name: string
          position?: number
          workspace_id: number
        }
        Update: {
          color?: string | null
          created_at?: string
          group_id?: number
          id?: never
          name?: string
          position?: number
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "creative_tag_options_group_id_workspace_id_fkey"
            columns: ["group_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "creative_tag_groups"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "creative_tag_options_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      editor_ad_link_events: {
        Row: {
          action: string
          actor: string | null
          created_at: string
          id: number
          link_id: number
          snapshot: NonNullable<Json>
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          action: string
          actor?: string | null
          created_at?: string
          id?: never
          link_id: number
          snapshot: NonNullable<Json>
          workspace_id: number
        }
        Update: {
          action?: string
          actor?: string | null
          created_at?: string
          id?: never
          link_id?: number
          snapshot?: NonNullable<Json>
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "editor_ad_link_events_link_id_workspace_id_fkey"
            columns: ["link_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "editor_ad_links"
            referencedColumns: ["id", "workspace_id"]
          },
        ]
      }
      editor_ad_links: {
        Row: {
          ad_id: number | null
          ad_set_id: number | null
          assigned_at: string
          assigned_by: string | null
          campaign_id: number | null
          editor_id: number
          id: number
          product_id: number | null
          role: Database["public"]["Enums"]["editor_role"]
          scope: Database["public"]["Enums"]["link_scope"]
          source: Database["public"]["Enums"]["ad_link_source"]
          unlinked_at: string | null
          unlinked_by: string | null
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          ad_id?: number | null
          ad_set_id?: number | null
          assigned_at?: string
          assigned_by?: string | null
          campaign_id?: number | null
          editor_id: number
          id?: never
          product_id?: number | null
          role: Database["public"]["Enums"]["editor_role"]
          scope: Database["public"]["Enums"]["link_scope"]
          source?: Database["public"]["Enums"]["ad_link_source"]
          unlinked_at?: string | null
          unlinked_by?: string | null
          workspace_id: number
        }
        Update: {
          ad_id?: number | null
          ad_set_id?: number | null
          assigned_at?: string
          assigned_by?: string | null
          campaign_id?: number | null
          editor_id?: number
          id?: never
          product_id?: number | null
          role?: Database["public"]["Enums"]["editor_role"]
          scope?: Database["public"]["Enums"]["link_scope"]
          source?: Database["public"]["Enums"]["ad_link_source"]
          unlinked_at?: string | null
          unlinked_by?: string | null
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "editor_ad_links_ad_id_workspace_id_fkey"
            columns: ["ad_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "ads"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "editor_ad_links_ad_set_id_workspace_id_fkey"
            columns: ["ad_set_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "ad_sets"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "editor_ad_links_campaign_id_workspace_id_fkey"
            columns: ["campaign_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "campaigns"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "editor_ad_links_editor_id_workspace_id_fkey"
            columns: ["editor_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "editors"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "editor_ad_links_product_id_workspace_id_fkey"
            columns: ["product_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "editor_ad_links_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      editor_hidden_auto_tags: {
        Row: {
          code: string
          created_at: string
          created_by: string | null
          editor_id: number
          id: number
          unit_key: string | null
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          code: string
          created_at?: string
          created_by?: string | null
          editor_id: number
          id?: never
          unit_key?: string | null
          workspace_id: number
        }
        Update: {
          code?: string
          created_at?: string
          created_by?: string | null
          editor_id?: number
          id?: never
          unit_key?: string | null
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "editor_hidden_auto_tags_editor_id_workspace_id_fkey"
            columns: ["editor_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "editors"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "editor_hidden_auto_tags_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      editor_tags: {
        Row: {
          created_at: string
          created_by: string | null
          editor_id: number
          id: number
          label: string
          unit_key: string | null
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          editor_id: number
          id?: never
          label: string
          unit_key?: string | null
          workspace_id: number
        }
        Update: {
          created_at?: string
          created_by?: string | null
          editor_id?: number
          id?: never
          label?: string
          unit_key?: string | null
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "editor_tags_editor_id_workspace_id_fkey"
            columns: ["editor_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "editors"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "editor_tags_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      editors: {
        Row: {
          avatar_url: string | null
          created_at: string
          display_name: string
          id: number
          is_active: boolean
          level: Database["public"]["Enums"]["editor_level"]
          notes: string | null
          updated_at: string
          user_id: string | null
          weekly_output_target: number | null
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          avatar_url?: string | null
          created_at?: string
          display_name: string
          id?: never
          is_active?: boolean
          level?: Database["public"]["Enums"]["editor_level"]
          notes?: string | null
          updated_at?: string
          user_id?: string | null
          weekly_output_target?: number | null
          workspace_id: number
        }
        Update: {
          avatar_url?: string | null
          created_at?: string
          display_name?: string
          id?: never
          is_active?: boolean
          level?: Database["public"]["Enums"]["editor_level"]
          notes?: string | null
          updated_at?: string
          user_id?: string | null
          weekly_output_target?: number | null
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "editors_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      meta_connections: {
        Row: {
          access_token_secret_id: string | null
          ad_account_id: string
          created_at: string
          created_by: string | null
          currency: string | null
          display_name: string | null
          id: number
          last_manual_sync_at: string | null
          last_sync_error: string | null
          last_synced_at: string | null
          next_sync_allowed_at: string | null
          provider: Database["public"]["Enums"]["meta_connection_provider"]
          status: Database["public"]["Enums"]["sync_status"]
          timezone_name: string | null
          token_expires_at: string | null
          updated_at: string
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          access_token_secret_id?: string | null
          ad_account_id: string
          created_at?: string
          created_by?: string | null
          currency?: string | null
          display_name?: string | null
          id?: never
          last_manual_sync_at?: string | null
          last_sync_error?: string | null
          last_synced_at?: string | null
          next_sync_allowed_at?: string | null
          provider?: Database["public"]["Enums"]["meta_connection_provider"]
          status?: Database["public"]["Enums"]["sync_status"]
          timezone_name?: string | null
          token_expires_at?: string | null
          updated_at?: string
          workspace_id: number
        }
        Update: {
          access_token_secret_id?: string | null
          ad_account_id?: string
          created_at?: string
          created_by?: string | null
          currency?: string | null
          display_name?: string | null
          id?: never
          last_manual_sync_at?: string | null
          last_sync_error?: string | null
          last_synced_at?: string | null
          next_sync_allowed_at?: string | null
          provider?: Database["public"]["Enums"]["meta_connection_provider"]
          status?: Database["public"]["Enums"]["sync_status"]
          timezone_name?: string | null
          token_expires_at?: string | null
          updated_at?: string
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "meta_connections_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      meta_synced_days: {
        Row: {
          connection_id: number
          metric_date: string
          purchase_action_type: string
          synced_at: string
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          connection_id: number
          metric_date: string
          purchase_action_type: string
          synced_at?: string
          workspace_id: number
        }
        Update: {
          connection_id?: number
          metric_date?: string
          purchase_action_type?: string
          synced_at?: string
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "meta_synced_days_connection_id_workspace_id_fkey"
            columns: ["connection_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "meta_connections"
            referencedColumns: ["id", "workspace_id"]
          },
        ]
      }
      products: {
        Row: {
          breakeven_roas: number | null
          created_at: string
          id: number
          is_active: boolean
          name: string
          target_cpa: number | null
          target_hold_rate_pct: number | null
          target_hook_rate_pct: number | null
          target_outbound_ctr_pct: number | null
          target_roas: number | null
          updated_at: string
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          breakeven_roas?: number | null
          created_at?: string
          id?: never
          is_active?: boolean
          name: string
          target_cpa?: number | null
          target_hold_rate_pct?: number | null
          target_hook_rate_pct?: number | null
          target_outbound_ctr_pct?: number | null
          target_roas?: number | null
          updated_at?: string
          workspace_id: number
        }
        Update: {
          breakeven_roas?: number | null
          created_at?: string
          id?: never
          is_active?: boolean
          name?: string
          target_cpa?: number | null
          target_hold_rate_pct?: number | null
          target_hook_rate_pct?: number | null
          target_outbound_ctr_pct?: number | null
          target_roas?: number | null
          updated_at?: string
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "products_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      sync_runs: {
        Row: {
          connection_id: number
          date_from: string | null
          date_to: string | null
          error: string | null
          finished_at: string | null
          id: number
          kind: Database["public"]["Enums"]["sync_run_kind"]
          rows_upserted: number
          started_at: string
          status: Database["public"]["Enums"]["sync_run_status"]
          usage_headers: Json | null
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          connection_id: number
          date_from?: string | null
          date_to?: string | null
          error?: string | null
          finished_at?: string | null
          id?: never
          kind: Database["public"]["Enums"]["sync_run_kind"]
          rows_upserted?: number
          started_at?: string
          status?: Database["public"]["Enums"]["sync_run_status"]
          usage_headers?: Json | null
          workspace_id: number
        }
        Update: {
          connection_id?: number
          date_from?: string | null
          date_to?: string | null
          error?: string | null
          finished_at?: string | null
          id?: never
          kind?: Database["public"]["Enums"]["sync_run_kind"]
          rows_upserted?: number
          started_at?: string
          status?: Database["public"]["Enums"]["sync_run_status"]
          usage_headers?: Json | null
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "sync_runs_connection_id_workspace_id_fkey"
            columns: ["connection_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "meta_connections"
            referencedColumns: ["id", "workspace_id"]
          },
        ]
      }
      workspace_billing: {
        Row: {
          billing_owner_id: string | null
          cancel_at_period_end: boolean
          current_period_end: string | null
          dodo_customer_id: string | null
          dodo_event_at: string | null
          dodo_payer_user_id: string | null
          dodo_product_id: string | null
          dodo_subscription_id: string | null
          status: string
          trial_ends_at: string | null
          trial_source: string
          trial_started_at: string | null
          updated_at: string
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          billing_owner_id?: string | null
          cancel_at_period_end?: boolean
          current_period_end?: string | null
          dodo_customer_id?: string | null
          dodo_event_at?: string | null
          dodo_payer_user_id?: string | null
          dodo_product_id?: string | null
          dodo_subscription_id?: string | null
          status: string
          trial_ends_at?: string | null
          trial_source?: string
          trial_started_at?: string | null
          updated_at?: string
          workspace_id: number
        }
        Update: {
          billing_owner_id?: string | null
          cancel_at_period_end?: boolean
          current_period_end?: string | null
          dodo_customer_id?: string | null
          dodo_event_at?: string | null
          dodo_payer_user_id?: string | null
          dodo_product_id?: string | null
          dodo_subscription_id?: string | null
          status?: string
          trial_ends_at?: string | null
          trial_source?: string
          trial_started_at?: string | null
          updated_at?: string
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "workspace_billing_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: true
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_feedback: {
        Row: {
          created_at: string
          id: number
          kind: string
          message: string
          route: string | null
          user_id: string
          user_role: string
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: never
          kind: string
          message: string
          route?: string | null
          user_id?: string
          user_role?: string
          workspace_id: number
        }
        Update: {
          created_at?: string
          id?: never
          kind?: string
          message?: string
          route?: string | null
          user_id?: string
          user_role?: string
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "workspace_feedback_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_invites: {
        Row: {
          accepted_at: string | null
          accepted_by: string | null
          created_at: string
          editor_id: number | null
          email: string
          expires_at: string
          id: number
          invited_by: string | null
          revoked_at: string | null
          revoked_by: string | null
          role: Database["public"]["Enums"]["workspace_role"]
          token_hash: string
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          accepted_at?: string | null
          accepted_by?: string | null
          created_at?: string
          editor_id?: number | null
          email: string
          expires_at?: string
          id?: never
          invited_by?: string | null
          revoked_at?: string | null
          revoked_by?: string | null
          role: Database["public"]["Enums"]["workspace_role"]
          token_hash: string
          workspace_id: number
        }
        Update: {
          accepted_at?: string | null
          accepted_by?: string | null
          created_at?: string
          editor_id?: number | null
          email?: string
          expires_at?: string
          id?: never
          invited_by?: string | null
          revoked_at?: string | null
          revoked_by?: string | null
          role?: Database["public"]["Enums"]["workspace_role"]
          token_hash?: string
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "workspace_invites_editor_id_workspace_id_fkey"
            columns: ["editor_id", "workspace_id"]
            isOneToOne: false
            referencedRelation: "editors"
            referencedColumns: ["id", "workspace_id"]
          },
          {
            foreignKeyName: "workspace_invites_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_join_codes: {
        Row: {
          code_hash: string
          disabled_at: string | null
          disabled_by: string | null
          enabled: boolean
          rotated_at: string
          rotated_by: string | null
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          code_hash: string
          disabled_at?: string | null
          disabled_by?: string | null
          enabled?: boolean
          rotated_at?: string
          rotated_by?: string | null
          workspace_id: number
        }
        Update: {
          code_hash?: string
          disabled_at?: string | null
          disabled_by?: string | null
          enabled?: boolean
          rotated_at?: string
          rotated_by?: string | null
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "workspace_join_codes_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: true
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_members: {
        Row: {
          created_at: string
          role: Database["public"]["Enums"]["workspace_role"]
          user_id: string
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          role: Database["public"]["Enums"]["workspace_role"]
          user_id: string
          workspace_id: number
        }
        Update: {
          created_at?: string
          role?: Database["public"]["Enums"]["workspace_role"]
          user_id?: string
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "workspace_members_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_settings: {
        Row: {
          attribution_setting: string
          attribution_settling_days: number
          breakeven_roas: number
          creative_weight: number
          editor_count_estimate: number | null
          editor_spend_currency: string | null
          formula_feedback: string | null
          matrix_split_score: number
          meta_sync_days: number
          min_3s_views_hold: number
          min_impressions_hook: number
          min_purchases_for_win: number | null
          min_qualified_videos_for_tier: number
          min_spend_qualified: number
          monthly_editor_spend: number | null
          onboarding_completed_at: string | null
          operations_weight: number
          purchase_action_type: string
          target_avg_revisions: number
          target_cpa: number | null
          target_creation_hours: number
          target_hold_rate_pct: number
          target_hook_rate_pct: number
          target_outbound_ctr_pct: number
          target_response_hours: number
          target_revision_hours: number
          target_roas: number
          target_weekly_approved_videos: number | null
          target_win_rate_pct: number
          tier_excellent_score: number
          tier_strong_score: number
          updated_at: string
          updated_by: string | null
          volume_weight: number
          w_creative_hold_rate: number
          w_creative_hook_rate: number
          w_creative_outbound_ctr: number
          w_creative_roas: number
          w_creative_win_rate: number
          w_ops_creation_time: number
          w_ops_response_time: number
          w_ops_revision_time: number
          w_ops_revisions: number
          win_rule: string
          win_unit_mode: string
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          attribution_setting?: string
          attribution_settling_days?: number
          breakeven_roas?: number
          creative_weight?: number
          editor_count_estimate?: number | null
          editor_spend_currency?: string | null
          formula_feedback?: string | null
          matrix_split_score?: number
          meta_sync_days?: number
          min_3s_views_hold?: number
          min_impressions_hook?: number
          min_purchases_for_win?: number | null
          min_qualified_videos_for_tier?: number
          min_spend_qualified?: number
          monthly_editor_spend?: number | null
          onboarding_completed_at?: string | null
          operations_weight?: number
          purchase_action_type?: string
          target_avg_revisions?: number
          target_cpa?: number | null
          target_creation_hours?: number
          target_hold_rate_pct?: number
          target_hook_rate_pct?: number
          target_outbound_ctr_pct?: number
          target_response_hours?: number
          target_revision_hours?: number
          target_roas?: number
          target_weekly_approved_videos?: number | null
          target_win_rate_pct?: number
          tier_excellent_score?: number
          tier_strong_score?: number
          updated_at?: string
          updated_by?: string | null
          volume_weight?: number
          w_creative_hold_rate?: number
          w_creative_hook_rate?: number
          w_creative_outbound_ctr?: number
          w_creative_roas?: number
          w_creative_win_rate?: number
          w_ops_creation_time?: number
          w_ops_response_time?: number
          w_ops_revision_time?: number
          w_ops_revisions?: number
          win_rule?: string
          win_unit_mode?: string
          workspace_id: number
        }
        Update: {
          attribution_setting?: string
          attribution_settling_days?: number
          breakeven_roas?: number
          creative_weight?: number
          editor_count_estimate?: number | null
          editor_spend_currency?: string | null
          formula_feedback?: string | null
          matrix_split_score?: number
          meta_sync_days?: number
          min_3s_views_hold?: number
          min_impressions_hook?: number
          min_purchases_for_win?: number | null
          min_qualified_videos_for_tier?: number
          min_spend_qualified?: number
          monthly_editor_spend?: number | null
          onboarding_completed_at?: string | null
          operations_weight?: number
          purchase_action_type?: string
          target_avg_revisions?: number
          target_cpa?: number | null
          target_creation_hours?: number
          target_hold_rate_pct?: number
          target_hook_rate_pct?: number
          target_outbound_ctr_pct?: number
          target_response_hours?: number
          target_revision_hours?: number
          target_roas?: number
          target_weekly_approved_videos?: number | null
          target_win_rate_pct?: number
          tier_excellent_score?: number
          tier_strong_score?: number
          updated_at?: string
          updated_by?: string | null
          volume_weight?: number
          w_creative_hold_rate?: number
          w_creative_hook_rate?: number
          w_creative_outbound_ctr?: number
          w_creative_roas?: number
          w_creative_win_rate?: number
          w_ops_creation_time?: number
          w_ops_response_time?: number
          w_ops_revision_time?: number
          w_ops_revisions?: number
          win_rule?: string
          win_unit_mode?: string
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "workspace_settings_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: true
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_walkthrough_state: {
        Row: {
          completed_steps: string[]
          status: string
          updated_at: string
          user_id: string
          workspace_id: number
        }
        ComputedFields: never
        Insert: {
          completed_steps?: string[]
          status?: string
          updated_at?: string
          user_id?: string
          workspace_id: number
        }
        Update: {
          completed_steps?: string[]
          status?: string
          updated_at?: string
          user_id?: string
          workspace_id?: number
        }
        Relationships: [
          {
            foreignKeyName: "workspace_walkthrough_state_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: false
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspace_zernio: {
        Row: {
          created_at: string
          external_id: string
          removing_account_id: string | null
          updated_at: string
          workspace_id: number
          zernio_account_id: string | null
          zernio_profile_id: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          external_id?: string
          removing_account_id?: string | null
          updated_at?: string
          workspace_id: number
          zernio_account_id?: string | null
          zernio_profile_id?: string | null
        }
        Update: {
          created_at?: string
          external_id?: string
          removing_account_id?: string | null
          updated_at?: string
          workspace_id?: number
          zernio_account_id?: string | null
          zernio_profile_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "workspace_zernio_workspace_id_fkey"
            columns: ["workspace_id"]
            isOneToOne: true
            referencedRelation: "workspaces"
            referencedColumns: ["id"]
          },
        ]
      }
      workspaces: {
        Row: {
          created_at: string
          created_by: string | null
          id: number
          name: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          id?: never
          name: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          id?: never
          name?: string
          updated_at?: string
        }
        Relationships: []
      }
    }
    Views: {
      ad_editor_assignments: {
        Row: {
          ad_id: number | null
          editor_id: number | null
          link_id: number | null
          product_id: number | null
          role: Database["public"]["Enums"]["editor_role"] | null
          source_scope: Database["public"]["Enums"]["link_scope"] | null
          workspace_id: number | null
        }
        ComputedFields: never
        Relationships: []
      }
    }
    Functions: {
      accept_workspace_invite: {
        Args: { p_token: string }
        Returns: {
          editor_id: number
          role: Database["public"]["Enums"]["workspace_role"]
          workspace_id: number
        }[]
      }
      apply_billing_event: {
        Args: {
          p_cancel_at_period_end: boolean
          p_checkout_nonce?: string
          p_customer_id: string
          p_event_at: string
          p_event_id: string
          p_event_type: string
          p_expected_product_id: string
          p_next_billing_at?: string
          p_past_due_ends_at?: string
          p_product_id: string
          p_status: string
          p_subscription_id: string
          p_workspace_id?: number
        }
        Returns: string
      }
      claim_avatar_upload: { Args: never; Returns: number }
      claim_pending_cleanup: {
        Args: { p_ids?: number[]; p_limit?: number }
        Returns: {
          attempts: number
          id: number
          kind: string
          payload: Json
        }[]
      }
      connect_zernio_ad_account: {
        Args: {
          p_ad_account_id: string
          p_currency?: string
          p_display_name?: string
          p_timezone_name?: string
          p_workspace_id: number
          p_zernio_account_id: string
        }
        Returns: {
          connection_id: number
          created: boolean
        }[]
      }
      create_billing_checkout_nonce: {
        Args: { p_user_id: string; p_workspace_id: number }
        Returns: string
      }
      create_creative_tag_starter: {
        Args: { p_workspace_id: number }
        Returns: undefined
      }
      create_free_workspace: {
        Args: { p_name: string; p_user_id: string }
        Returns: number
      }
      create_promo_invite: {
        Args: {
          p_code?: string
          p_expires_at?: string
          p_free_days?: number
          p_label?: string
          p_max_uses?: number
        }
        Returns: {
          code: string
          expires_at: string
          free_days: number
          id: number
          max_uses: number
        }[]
      }
      create_self_serve_workspace: {
        Args: { p_name: string; p_promo_code?: string; p_user_id: string }
        Returns: {
          access: string
          trial_ends_at: string
          workspace_id: number
        }[]
      }
      create_workspace_invite: {
        Args: {
          p_editor_id?: number
          p_email: string
          p_role: Database["public"]["Enums"]["workspace_role"]
          p_workspace_id: number
        }
        Returns: {
          created_at: string
          editor_id: number
          email: string
          expires_at: string
          id: number
          invited_by: string
          role: Database["public"]["Enums"]["workspace_role"]
          token: string
          workspace_id: number
        }[]
      }
      delete_account: {
        Args: { p_billing_enabled: boolean; p_user_id: string }
        Returns: Json
      }
      delete_workspace: {
        Args: {
          p_billing_enabled: boolean
          p_confirm_name: string
          p_user_id: string
          p_workspace_id: number
          p_zernio_enabled: boolean
        }
        Returns: Json
      }
      disable_workspace_join_code: {
        Args: { p_workspace_id: number }
        Returns: {
          disabled_at: string
          enabled: boolean
          rotated_at: string
        }[]
      }
      disconnect_meta_connection: {
        Args: { p_connection_id: number; p_workspace_id: number }
        Returns: {
          removing_account_id: string | null
          was_provider: Database["public"]["Enums"]["meta_connection_provider"]
        }[]
      }
      finish_pending_cleanup: {
        Args: { p_error?: string; p_id: number }
        Returns: undefined
      }
      get_account_deletion_status: {
        Args: {
          p_billing_enabled: boolean
          p_session_id: string
          p_user_id: string
        }
        Returns: Json
      }
      get_creative_library_editors: {
        Args: { p_workspace_id: number }
        Returns: {
          avatar_url: string
          display_name: string
          editor_id: number
        }[]
      }
      get_creative_library_items: {
        Args: {
          p_date_from: string
          p_date_to: string
          p_editor_id?: number
          p_limit?: number
          p_offset?: number
          p_search?: string
          p_tag_option_ids?: number[]
          p_workspace_id: number
        }
        Returns: Json
      }
      get_editor_notes: {
        Args: { p_editor_ids?: number[]; p_workspace_id: number }
        Returns: Json
      }
      get_editor_spend_summary: {
        Args: { p_workspace_id: number }
        Returns: Json
      }
      get_meta_token: { Args: { p_connection_id: number }; Returns: string }
      promote_workspace_owner: {
        Args: { p_user_id: string; p_workspace_id: number }
        Returns: {
          role: Database["public"]["Enums"]["workspace_role"]
          user_id: string
        }[]
      }
      regenerate_my_avatar: {
        Args: { p_workspace_id: number }
        Returns: string
      }
      get_my_editor_performance: {
        Args: { p_date_from: string; p_date_to: string; p_workspace_id: number }
        Returns: Json
      }
      get_owner_editor_detail: {
        Args: {
          p_date_from: string
          p_date_to: string
          p_editor_id: number
          p_product_id?: number
          p_role?: Database["public"]["Enums"]["editor_role"]
          p_workspace_id: number
        }
        Returns: Json
      }
      get_owner_scoreboard: {
        Args: {
          p_date_from: string
          p_date_to: string
          p_product_id?: number
          p_role?: Database["public"]["Enums"]["editor_role"]
          p_workspace_id: number
        }
        Returns: Json
      }
      get_workspace_billing: {
        Args: { p_workspace_id: number }
        Returns: {
          access: string
          billed: boolean
          billed_in_other_workspace: boolean
          can_manage: boolean
          cancel_at_period_end: boolean
          current_period_end: string
          has_portal: boolean
          status: string
          trial_ends_at: string
          trial_source: string
        }[]
      }
      get_workspace_billing_v2: {
        Args: { p_workspace_id: number }
        Returns: {
          access: string
          billed: boolean
          billed_in_other_workspace: boolean
          can_manage: boolean
          cancel_at_period_end: boolean
          current_period_end: string
          has_cloud: boolean
          has_portal: boolean
          status: string
          trial_ends_at: string
          trial_source: string
        }[]
      }
      get_workspace_leaderboard: {
        Args: {
          p_date_from: string
          p_date_to: string
          p_role?: Database["public"]["Enums"]["editor_role"]
          p_workspace_id: number
        }
        Returns: Json
      }
      get_workspace_product_options: {
        Args: { p_workspace_id: number }
        Returns: {
          id: number
          is_active: boolean
          name: string
        }[]
      }
      join_workspace_with_code: {
        Args: {
          p_code: string
          p_display_name: string
          p_level: Database["public"]["Enums"]["editor_level"]
        }
        Returns: {
          editor_id: number
          level: Database["public"]["Enums"]["editor_level"]
          outcome: string
          retry_after_seconds: number
          role: Database["public"]["Enums"]["workspace_role"]
          workspace_id: number
        }[]
      }
      leave_workspace: {
        Args: { p_workspace_id: number }
        Returns: {
          role: Database["public"]["Enums"]["workspace_role"]
          unlinked_editor_id: number
          workspace_id: number
        }[]
      }
      list_promo_invites: {
        Args: never
        Returns: {
          code_prefix: string
          created_at: string
          expires_at: string
          free_days: number
          id: number
          label: string
          max_uses: number
          revoked_at: string
          status: string
          uses_count: number
        }[]
      }
      preview_promo_invite: {
        Args: { p_client_key?: string; p_code: string }
        Returns: {
          free_days: number
          reason: string
          valid: boolean
        }[]
      }
      remove_workspace_member: {
        Args: { p_user_id: string; p_workspace_id: number }
        Returns: {
          role: Database["public"]["Enums"]["workspace_role"]
          unlinked_editor_id: number
          user_id: string
        }[]
      }
      revoke_promo_invite: { Args: { p_invite_id: number }; Returns: boolean }
      revoke_workspace_invite: {
        Args: { p_invite_id: number; p_workspace_id: number }
        Returns: {
          accepted_at: string
          accepted_by: string
          created_at: string
          editor_id: number
          email: string
          expires_at: string
          id: number
          invited_by: string
          revoked_at: string
          revoked_by: string
          role: Database["public"]["Enums"]["workspace_role"]
          workspace_id: number
        }[]
      }
      rotate_workspace_join_code: {
        Args: { p_workspace_id: number }
        Returns: {
          code: string
          enabled: boolean
          rotated_at: string
        }[]
      }
      set_creative_ad_tag: {
        Args: {
          p_ad_id: number
          p_applied: boolean
          p_tag_option_id: number
          p_workspace_id: number
        }
        Returns: number[]
      }
      set_creative_ad_tags: {
        Args: {
          p_ad_id: number
          p_tag_option_ids: number[]
          p_workspace_id: number
        }
        Returns: number[]
      }
      set_creative_library_cell: {
        Args: {
          p_ad_id: number
          p_column_id: number
          p_value?: Json
          p_workspace_id: number
        }
        Returns: undefined
      }
      set_meta_token: {
        Args: {
          p_connection_id: number
          p_expires_at?: string
          p_token: string
        }
        Returns: undefined
      }
      submit_editor_brief: {
        Args: {
          p_drive_url: string
          p_notes?: string
          p_product_id: number
          p_role: Database["public"]["Enums"]["editor_role"]
          p_title: string
          p_workspace_id: number
        }
        Returns: Database["public"]["Tables"]["briefs"]["Row"]
        SetofOptions: {
          from: "*"
          to: "briefs"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      transition_brief: {
        Args: {
          p_action: Database["public"]["Enums"]["brief_action"]
          p_brief_id: number
          p_drive_url?: string
          p_feedback?: string
          p_workspace_id: number
        }
        Returns: Database["public"]["Tables"]["briefs"]["Row"]
        SetofOptions: {
          from: "*"
          to: "briefs"
          isOneToOne: true
          isSetofReturn: false
        }
      }
    }
    Enums: {
      ad_link_source: "manual" | "auto_ai"
      brief_action: "accept" | "submit" | "request_revision" | "approve" | "cancel"
      brief_source: "admin_assigned" | "editor_submitted"
      brief_status:
        | "assigned"
        | "in_progress"
        | "waiting_for_review"
        | "revising"
        | "approved"
        | "cancelled"
      editor_level: "editor" | "intern"
      editor_role: "full" | "hook" | "body" | "cta"
      link_scope: "campaign" | "ad_set" | "ad"
      meta_connection_provider: "meta_token" | "zernio" | "csv_only"
      sync_run_kind: "tree" | "insights_hot" | "insights_backfill"
      sync_run_status: "running" | "succeeded" | "failed" | "throttled"
      sync_status: "never_synced" | "syncing" | "ok" | "delayed" | "error"
      workspace_role: "owner" | "admin" | "editor"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {
      ad_link_source: ["manual", "auto_ai"],
      brief_action: ["accept", "submit", "request_revision", "approve", "cancel"],
      brief_source: ["admin_assigned", "editor_submitted"],
      brief_status: [
        "assigned",
        "in_progress",
        "waiting_for_review",
        "revising",
        "approved",
        "cancelled",
      ],
      editor_level: ["editor", "intern"],
      editor_role: ["full", "hook", "body", "cta"],
      link_scope: ["campaign", "ad_set", "ad"],
      meta_connection_provider: ["meta_token", "zernio", "csv_only"],
      sync_run_kind: ["tree", "insights_hot", "insights_backfill"],
      sync_run_status: ["running", "succeeded", "failed", "throttled"],
      sync_status: ["never_synced", "syncing", "ok", "delayed", "error"],
      workspace_role: ["owner", "admin", "editor"],
    },
  },
} as const
