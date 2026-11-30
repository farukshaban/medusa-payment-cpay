import { ModuleProvider, Modules } from "@medusajs/framework/utils"
import CPayProviderService from "./service"

export default ModuleProvider(Modules.PAYMENT, {
  services: [CPayProviderService],
})
